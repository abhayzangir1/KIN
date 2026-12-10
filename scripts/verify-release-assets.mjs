import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const platformAssets = new Map([
  ['windows-x64', [['x64-setup.exe'], ['x64_en-US.msi', 'x64.msi']]],
  ['macos-arm64', [['aarch64.dmg']]],
  ['linux-x64', [['amd64.AppImage'], ['amd64.deb']]],
  ['linux-arm64', [['aarch64.AppImage'], ['arm64.deb']]],
]);

function selectAssets(filenames, tag, requiredSuffixes) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Expected a version tag such as v0.1.5.');
  const version = tag.slice(1);
  return requiredSuffixes.map(suffixes => {
    const candidates = filenames.filter(name => suffixes.some(suffix => name.toLowerCase().endsWith(`_${suffix.toLowerCase()}`)));
    if (candidates.length !== 1 || !suffixes.some(suffix => ['KIN', 'kin'].some(product => candidates[0] === `${product}_${version}_${suffix}`))) {
      throw new Error(`Expected exactly one ${tag} release asset with one of these suffixes: ${suffixes.join(', ')}.`);
    }
    return candidates[0];
  }).sort();
}

async function assertRegularAsset(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size === 0) throw new Error(`Release asset must be a nonempty regular file: ${path.basename(file)}`);
}

export async function hashReleaseAsset(file) {
  await assertRegularAsset(file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function stageReleaseAssets(files, tag, platform, destination) {
  const suffixes = platformAssets.get(platform);
  if (!suffixes || !Array.isArray(files) || files.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('Expected a supported platform and a list of absolute bundle paths.');
  }
  const filenames = files.map(file => path.basename(file));
  const selected = selectAssets(filenames, tag, suffixes);
  await mkdir(destination);
  for (const filename of selected) {
    const file = files[filenames.indexOf(filename)];
    await assertRegularAsset(file);
    await copyFile(file, path.join(destination, filename), constants.COPYFILE_EXCL);
  }
}

export async function createReleaseManifest(assetDir, tag) {
  const filenames = await readdir(assetDir);
  const selected = selectAssets(filenames, tag, [...platformAssets.values()].flat());
  if (selected.length !== filenames.length) throw new Error('Unexpected file in release assets.');

  const lines = [];
  for (const filename of selected) {
    lines.push(`${await hashReleaseAsset(path.join(assetDir, filename))}  ${filename}`);
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, tag, output, platform] = process.argv.slice(2);
  if (!mode || !tag || !output) {
    throw new Error('Usage: node scripts/verify-release-assets.mjs ASSET_DIR TAG MANIFEST or --stage TAG DESTINATION PLATFORM');
  }
  if (mode === '--stage') {
    await stageReleaseAssets(JSON.parse(process.env.KIN_BUNDLE_PATHS || 'null'), tag, platform, output);
  } else {
    await writeFile(output, await createReleaseManifest(mode, tag), { flag: 'wx' });
  }
}
