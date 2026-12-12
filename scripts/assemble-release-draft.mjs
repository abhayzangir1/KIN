import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createReleaseManifest, hashReleaseAsset } from './verify-release-assets.mjs';
import { verifyReleaseSignature } from './release-signing.mjs';

const checksumName = 'SHA256SUMS.txt';
const execGh = promisify(execFile);
async function runGh(args) {
  const { stdout } = await execGh('gh', args, { maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

function ownerMarker({ repo, tag, commit, runId }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^v\d+\.\d+\.\d+$/.test(tag) ||
      !/^[\da-f]{40}$/.test(commit) || !/^\d+$/.test(runId)) {
    throw new Error('Expected a repository, stable tag, source commit and GitHub Actions run ID.');
  }
  return `<!-- KIN release run ${runId}, commit ${commit} -->`;
}

async function findOwnedDraft(context, gh) {
  const marker = ownerMarker(context);
  const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${context.repo}/releases?per_page=100`]));
  const matches = pages.flat().filter(release => release.tag_name === context.tag);
  if (matches.some(release => release.draft !== true)) throw new Error(`Release ${context.tag} is already published.`);
  if (matches.length > 1) throw new Error(`Multiple release drafts exist for ${context.tag}.`);
  const [release] = matches;
  if (release && !release.body?.split(/\r?\n/).includes(marker)) {
    throw new Error(`Release ${context.tag} already exists outside this workflow run.`);
  }
  return release;
}

async function verifyUploads(release, expected, context, gh) {
  if (!Array.isArray(release.assets)) throw new Error('GitHub did not return the draft asset list.');
  const names = new Set();
  for (const asset of release.assets) {
    if (asset.state !== 'uploaded' || names.has(asset.name) || !expected.has(asset.name)) {
      throw new Error(`Unexpected, incomplete or duplicate draft asset: ${asset.name}`);
    }
    names.add(asset.name);
  }
  if (names.size === 0) return names;

  const root = await realpath(tmpdir());
  const scratch = await mkdtemp(path.join(root, 'kin-release-download-'));
  try {
    await gh(['release', 'download', context.tag, '--repo', context.repo, '--dir', scratch,
      ...[...names].flatMap(name => ['--pattern', name])]);
    const files = await readdir(scratch);
    if (files.length !== names.size || files.some(file => !names.has(file))) {
      throw new Error('Downloaded assets differ from the draft asset list.');
    }
    for (const file of files) {
      if (await hashReleaseAsset(path.join(scratch, file)) !== expected.get(file).digest) {
        throw new Error(`Uploaded asset has different bytes: ${file}`);
      }
    }
  } finally {
    const resolved = await realpath(scratch);
    if (path.dirname(resolved) !== root || !path.basename(resolved).startsWith('kin-release-download-')) {
      throw new Error('Draft download directory moved outside the temporary root.');
    }
    await rm(resolved, { recursive: true, force: true });
  }
  return names;
}

function assetSnapshot({ assets }) {
  return JSON.stringify(assets.map(({ id, name, state, size, digest, updated_at }) =>
    [id, name, state, size, digest, updated_at]).sort((left, right) => left[1].localeCompare(right[1])));
}

export async function assembleReleaseDraft(context, gh = runGh) {
  const { tag, repo, assetDir, manifestPath } = context;
  const marker = ownerMarker(context);
  const manifest = await createReleaseManifest(assetDir, tag);
  const manifestDigest = createHash('sha256').update(manifest).digest('hex');
  if (path.basename(manifestPath) !== checksumName || await hashReleaseAsset(manifestPath) !== manifestDigest) {
    throw new Error('The local checksum manifest does not match the verified assets.');
  }
  const signaturePath = `${manifestPath}.sig`;
  const signatureDigest = await hashReleaseAsset(signaturePath);
  const signature = await readFile(signaturePath);
  if (createHash('sha256').update(signature).digest('hex') !== signatureDigest) {
    throw new Error('The release manifest signature changed while being verified.');
  }
  await verifyReleaseSignature(Buffer.from(manifest, 'utf8'), signature, context.publicKeyFile);
  const expected = new Map(manifest.trimEnd().split('\n').map(line => {
    const [digest, name] = line.split('  ');
    return [name, { digest, file: path.resolve(assetDir, name) }];
  }));
  expected.set(checksumName, { digest: manifestDigest, file: path.resolve(manifestPath) });
  expected.set(`${checksumName}.sig`, { digest: signatureDigest, file: path.resolve(signaturePath) });

  let draft = await findOwnedDraft(context, gh);
  if (!draft) {
    await gh(['release', 'create', tag, '--repo', repo, '--verify-tag', '--draft', '--title', `KIN ${tag}`,
      '--notes', `Windows x64, macOS Apple Silicon, and Linux x64 and ARM64 desktop packages. Verify SHA256SUMS.txt.sig with the release public key, then compare your installer against SHA256SUMS.txt.\n\n${marker}`]);
    draft = await findOwnedDraft(context, gh);
  }
  if (!Number.isSafeInteger(draft?.id)) throw new Error('The owned release draft could not be found.');

  const before = await verifyUploads(draft, expected, context, gh);
  const missing = [...expected.entries()].filter(([name]) => !before.has(name)).map(([, entry]) => entry.file);
  let verifiedDraft = draft;
  let uploaded = before;
  if (missing.length) {
    const current = await findOwnedDraft(context, gh);
    if (current?.id !== draft.id || assetSnapshot(current) !== assetSnapshot(draft)) {
      throw new Error('The release draft changed before upload.');
    }
    await gh(['release', 'upload', tag, '--repo', repo, ...missing]);
    verifiedDraft = await findOwnedDraft(context, gh);
    if (verifiedDraft?.id !== draft.id) throw new Error('The release draft changed during upload.');
    uploaded = await verifyUploads(verifiedDraft, expected, context, gh);
  }
  if (uploaded.size !== expected.size) throw new Error('The draft is missing verified release assets.');
  const final = await findOwnedDraft(context, gh);
  if (final?.id !== draft.id || assetSnapshot(final) !== assetSnapshot(verifiedDraft)) {
    throw new Error('The draft asset list changed during verification.');
  }
  return uploaded.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [assetDir, manifestPath] = process.argv.slice(2);
  const context = {
    repo: process.env.GITHUB_REPOSITORY, tag: process.env.RELEASE_TAG,
    runId: process.env.GITHUB_RUN_ID, commit: process.env.RELEASE_COMMIT,
  };
  if (assetDir === '--check') {
    await findOwnedDraft(context, runGh);
  } else {
    if (!assetDir || !manifestPath) throw new Error('Usage: assemble-release-draft.mjs ASSET_DIR MANIFEST or --check');
    const count = await assembleReleaseDraft({ ...context, assetDir, manifestPath });
    console.log(`Verified ${count} uploaded assets on the release draft.`);
  }
}
