import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createReleaseManifest, stageReleaseAssets } from '../../scripts/verify-release-assets.mjs';
import { assembleReleaseDraft } from '../../scripts/assemble-release-draft.mjs';
import { signReleaseManifest } from '../../scripts/release-signing.mjs';

const tempRoot = realpathSync(tmpdir());
const names = [
  'KIN_0.1.5_x64-setup.exe', 'KIN_0.1.5_x64_en-US.msi', 'KIN_0.1.5_aarch64.dmg',
  'KIN_0.1.5_amd64.AppImage', 'kin_0.1.5_amd64.deb', 'KIN_0.1.5_aarch64.AppImage', 'kin_0.1.5_arm64.deb',
];

describe('Draft release checksum manifest', () => {
  let assets: string;

  beforeEach(() => {
    assets = mkdtempSync(path.join(tempRoot, 'kin-release-assets-'));
    for (const name of names) writeFileSync(path.join(assets, name), `fixture for ${name}`);
  });

  afterEach(() => {
    const resolved = realpathSync(assets);
    expect(path.dirname(resolved)).toBe(tempRoot);
    expect(path.basename(resolved)).toMatch(/^kin-release-assets-/);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });

  it('hashes every required asset, including the locale-qualified WiX MSI', async () => {
    const manifest = await createReleaseManifest(assets, 'v0.1.5');
    expect(manifest.trimEnd().split('\n')).toEqual([...names].sort().map(name =>
      `${createHash('sha256').update(`fixture for ${name}`).digest('hex')}  ${name}`));
  });

  it('rejects duplicate MSI filename variants', async () => {
    writeFileSync(path.join(assets, 'KIN_0.1.5_x64.msi'), 'duplicate installer');
    await expect(createReleaseManifest(assets, 'v0.1.5')).rejects.toThrow('x64_en-US.msi, x64.msi');
  });

  it('rejects an MSI from a different version', async () => {
    renameSync(path.join(assets, 'KIN_0.1.5_x64_en-US.msi'), path.join(assets, 'KIN_0.1.4_x64_en-US.msi'));
    await expect(createReleaseManifest(assets, 'v0.1.5')).rejects.toThrow('Expected exactly one v0.1.5 release asset');
  });

  it('stages only the Windows installers from the reported build outputs', async () => {
    const stage = path.join(assets, 'windows');
    await stageReleaseAssets(names.map(name => path.join(assets, name)), 'v0.1.5', 'windows-x64', stage);
    expect(readdirSync(stage).sort()).toEqual(names.slice(0, 2).sort());
    expect(readFileSync(path.join(stage, names[0]), 'utf8')).toBe(`fixture for ${names[0]}`);
  });

  it('rejects an unexpected or leftover asset even when every installer is present', async () => {
    writeFileSync(path.join(assets, 'latest.json'), '{}');
    await expect(createReleaseManifest(assets, 'v0.1.5')).rejects.toThrow('Unexpected file');
  });

  it('rejects a different product with the expected installer version and suffix', async () => {
    renameSync(path.join(assets, names[0]), path.join(assets, 'Other_0.1.5_x64-setup.exe'));
    await expect(createReleaseManifest(assets, 'v0.1.5')).rejects.toThrow('Expected exactly one v0.1.5 release asset');
  });

  it('rejects an empty installer instead of producing an integrity manifest', async () => {
    writeFileSync(path.join(assets, names[0]), '');
    await expect(createReleaseManifest(assets, 'v0.1.5')).rejects.toThrow('nonempty regular file');
  });

  describe('draft upload and retry', () => {
    const signingKeys = generateKeyPairSync('ed25519');
    const privateKey = Buffer.from(signingKeys.privateKey.export({ format: 'pem', type: 'pkcs8' })).toString('base64');
    const publicKey = signingKeys.publicKey.export({ format: 'pem', type: 'spki' });

    async function fixture() {
      const assetDir = path.join(assets, 'local-assets');
      mkdirSync(assetDir);
      for (const name of names) renameSync(path.join(assets, name), path.join(assetDir, name));
      const context = {
        repo: 'fixtures/kin', tag: 'v0.1.5', commit: 'a'.repeat(40), runId: '1234', assetDir,
        manifestPath: path.join(assets, 'SHA256SUMS.txt'),
        publicKeyFile: path.join(assets, 'release-signing.pub'),
      };
      writeFileSync(context.manifestPath, await createReleaseManifest(assetDir, context.tag));
      writeFileSync(context.publicKeyFile, publicKey);
      await signReleaseManifest(context.manifestPath, privateKey, context.publicKeyFile);
      const commands: string[][] = [];
      const uploaded = new Map<string, Buffer>();
      const state = {
        id: 42, tag_name: context.tag, draft: true,
        body: `<!-- KIN release run ${context.runId}, commit ${context.commit} -->`,
        exists: false, stopAfterOneUpload: false, swapIdOnDownload: false, duplicateDraft: false,
      };
      const gh = async (args: string[]) => {
        commands.push(args);
        if (args[0] === 'api') {
          expect(args).toEqual(['api', '--paginate', '--slurp', `repos/${context.repo}/releases?per_page=100`]);
          const records = [...uploaded.entries()].map(([name, bytes], index) => ({
            id: index + 10, name, state: 'uploaded', size: bytes.length,
          }));
          const release = { ...state, assets: records };
          const sameTagDrafts = state.duplicateDraft ? [{ ...release, draft: true, id: -1 }] : [];
          return JSON.stringify([state.exists ? [release, ...sameTagDrafts] : []]);
        }
        expect(args.slice(0, 1)).toEqual(['release']);
        expect(args.slice(2, 5)).toEqual([context.tag, '--repo', context.repo]);
        if (args[1] === 'create') {
          expect(args).toContain('--draft');
          expect(args).toContain('--verify-tag');
          expect(args).toContain('--verify-tag');
          expect(args.at(-1)).toContain(state.body);
          state.exists = true;
        } else if (args[1] === 'upload') {
          for (const file of args.slice(5)) {
            const name = path.basename(file);
            expect(uploaded.has(name)).toBe(false);
            uploaded.set(name, readFileSync(file));
            if (state.stopAfterOneUpload) throw new Error('Fixture interrupted upload');
          }
        } else if (args[1] === 'download') {
          expect(args[5]).toBe('--dir');
          expect(args.slice(7)).toEqual([...uploaded.keys()].flatMap(name => ['--pattern', name]));
          for (const [name, bytes] of uploaded) writeFileSync(path.join(args[6], name), bytes);
          if (state.swapIdOnDownload) state.id++;
        } else {
          throw new Error(`Unexpected GitHub CLI operation: ${args.join(' ')}`);
        }
        return '';
      };
      return { context, gh, state, commands, uploaded };
    }

    it('resumes an interrupted upload, then rechecks a completed draft without uploading again', async () => {
      const { context, gh, state, commands, uploaded } = await fixture();
      state.stopAfterOneUpload = true;
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow('Fixture interrupted upload');
      expect(uploaded.size).toBe(1);
      const [first] = uploaded.keys();

      state.stopAfterOneUpload = false;
      await expect(assembleReleaseDraft(context, gh)).resolves.toBe(9);
      expect(uploaded.get('SHA256SUMS.txt.sig')).toEqual(readFileSync(`${context.manifestPath}.sig`));
      const uploads = commands.filter(args => args[1] === 'upload');
      expect(uploads).toHaveLength(2);
      expect(uploads[1].slice(5).map(file => path.basename(file))).not.toContain(first);
      expect(commands.filter(args => args[1] === 'create')).toHaveLength(1);

      await expect(assembleReleaseDraft(context, gh)).resolves.toBe(9);
      expect(commands.filter(args => args[1] === 'upload')).toHaveLength(2);
    });

    it.each(['published', 'another run', 'another commit', 'duplicate drafts'])('leaves an existing release from %s untouched', async (variant) => {
      const { context, gh, state, commands } = await fixture();
      state.exists = true;
      if (variant === 'published') {
        state.draft = false;
        state.duplicateDraft = true;
      }
      if (variant === 'duplicate drafts') state.duplicateDraft = true;
      if (variant === 'another run') state.body = state.body.replace('1234', '5678');
      if (variant === 'another commit') state.body = state.body.replace(context.commit, 'b'.repeat(40));
      const message = variant === 'published' ? 'already published' :
        variant === 'duplicate drafts' ? 'Multiple release drafts' : 'outside this workflow run';
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow(message);
      expect(commands.map(args => args[0])).toEqual(['api']);
    });

    it('rejects altered bytes on a partial draft before uploading missing assets', async () => {
      const { context, gh, state, commands, uploaded } = await fixture();
      state.exists = true;
      uploaded.set(names[0], Buffer.from('changed payload'));
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow(`different bytes: ${names[0]}`);
      expect(commands.some(args => args[1] === 'upload')).toBe(false);
    });

    it('rejects a replaced draft before uploading missing assets', async () => {
      const { context, gh, state, commands, uploaded } = await fixture();
      state.exists = true;
      state.swapIdOnDownload = true;
      uploaded.set(names[0], readFileSync(path.join(context.assetDir, names[0])));
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow('changed before upload');
      expect(commands.some(args => args[1] === 'upload')).toBe(false);
    });

    it('rejects a stale local manifest before contacting GitHub', async () => {
      const { context, gh, commands } = await fixture();
      writeFileSync(context.manifestPath, 'stale SHA256SUMS.txt');
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow('local checksum manifest does not match');
      expect(commands).toEqual([]);
    });

    it('refuses a forged or missing manifest signature before contacting GitHub', async () => {
      const { context, gh, commands } = await fixture();
      const signature = `${context.manifestPath}.sig`;
      writeFileSync(signature, Buffer.alloc(64));
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow('invalid Ed25519 signature');
      rmSync(signature);
      await expect(assembleReleaseDraft(context, gh)).rejects.toThrow('ENOENT');
      expect(commands).toEqual([]);
    });

    it('refuses a private key that differs from the pinned public key', async () => {
      const { context } = await fixture();
      const wrongKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
      writeFileSync(context.publicKeyFile, wrongKey);
      rmSync(`${context.manifestPath}.sig`);
      await expect(signReleaseManifest(context.manifestPath, privateKey, context.publicKeyFile)).rejects.toThrow('invalid Ed25519 signature');
      expect(readdirSync(assets)).not.toContain('SHA256SUMS.txt.sig');
    });
  });
});
