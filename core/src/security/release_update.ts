import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAsset, isSea } from 'node:sea';
import packageMetadata from '../../package.json' with { type: 'json' };
import { parseReleasePublicKey, platformAssets, selectAssets, verifyReleaseManifest } from '../../../scripts/lib/release-trust.mjs';
import { assertEgressAllowed, type EgressConsentSettings } from './egress_policy.js';

export const coreVersion: string = packageMetadata.version;
const repo = 'abhayzangir1/KIN';
const latest = new URL(`https://api.github.com/repos/${repo}/releases/latest`);
const assetOrigin = 'https://github.com';
const manifestName = 'SHA256SUMS.txt';
const signatureName = `${manifestName}.sig`;
const downloadOrigins = new Set([
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
]);

export class ReleaseUpdateUnavailable extends Error {}
export class ReleaseSelectionChanged extends Error {}
const maxInstallerBytes = 256 * 1024 * 1024;

interface ReleaseCheckOptions {
  consent: () => EgressConsentSettings | undefined;
  signal?: AbortSignal;
  currentVersion?: string;
  platform?: string;
  readKey?: () => Promise<Uint8Array | undefined>;
  fetcher?: typeof fetch;
}

interface ReleaseSelection {
  tag: string;
  name: string;
  sha256: string;
}

async function fetchReleaseAsset(url: URL, signal: AbortSignal, options: ReleaseCheckOptions, allowAssetRedirects: boolean) {
  for (let hops = 0; hops <= 3; hops++) {
    signal.throwIfAborted();
    assertEgressAllowed(url.href, 'release_update', options.consent);
    const response = await (options.fetcher ?? fetch)(url, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'KIN-Release-Check' },
    });
    if (!allowAssetRedirects || ![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location) throw new Error('Release asset redirect omitted its destination.');
    url = new URL(location, url);
    if (!downloadOrigins.has(url.origin) || url.username || url.password || url.hash) {
      throw new Error('Release asset redirected outside GitHub’s download service.');
    }
  }
  throw new Error('Too many release asset redirects.');
}

async function loadReleaseKey(): Promise<Uint8Array | undefined> {
  if (isSea()) {
    try {
      return new Uint8Array(getAsset('release-signing.pub'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_SINGLE_EXECUTABLE_APPLICATION_ASSET_NOT_FOUND') return undefined;
      throw error;
    }
  }
  return readFile(new URL('../../../scripts/release-signing.pub', import.meta.url)).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

function versionParts(version: unknown): number[] {
  if (typeof version !== 'string' || !/^v?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw new Error('Invalid stable release version.');
  }
  return version.replace(/^v/, '').split('.').map(Number);
}

async function readResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Release server did not return an asset.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) throw new Error('Release response exceeded its size limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function checkSignedRelease(options: ReleaseCheckOptions) {
  const {
    consent, signal, currentVersion = coreVersion,
    platform = `${process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`,
    readKey = loadReleaseKey,
  } = options;
  assertEgressAllowed(latest.href, 'release_update', consent);
  const suffixes = platformAssets.get(platform);
  if (!suffixes) throw new ReleaseUpdateUnavailable('Signed release checks are unavailable on this platform.');
  const publicKey = await readKey();
  if (!publicKey) throw new ReleaseUpdateUnavailable('This build does not have a trusted release signing key.');
  const key = parseReleasePublicKey(publicKey);
  const timeout = AbortSignal.timeout(12_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const read = async (url: URL, limit: number, releaseAsset = false) =>
    readResponse(await fetchReleaseAsset(url, requestSignal, options, releaseAsset), limit);

  const release = JSON.parse((await read(latest, 1024 * 1024)).toString('utf8')) as {
    tag_name?: unknown; draft?: boolean; prerelease?: boolean; assets?: unknown;
  };
  if (typeof release?.tag_name !== 'string' || !release.tag_name.startsWith('v') ||
      release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new Error('GitHub did not return a stable published release.');
  }
  const tag = release.tag_name;
  const releaseAssets = release.assets;
  const candidate = versionParts(tag);
  const installed = versionParts(currentVersion);
  const difference = candidate.map((part, index) => part - installed[index]).find(part => part !== 0) ?? 0;
  if (difference < 1) return { status: 'no_update' as const, currentVersion };

  const base = `${assetOrigin}/${repo}/releases/download/${tag}/`;
  const asset = (name: string) => {
    const matches = releaseAssets.filter(item => item?.name === name);
    if (matches.length !== 1 || matches[0].browser_download_url !== base + name) {
      throw new Error('Release assets are missing, ambiguous, or use an unexpected URL.');
    }
    return new URL(base + name);
  };
  const manifest = await read(asset(manifestName), 64 * 1024, true);
  const signature = await read(asset(signatureName), 64, true);
  verifyReleaseManifest(manifest, signature, key);

  const entries = new Map<string, string>();
  for (const line of manifest.toString('utf8').replace(/\n$/, '').split('\n')) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || entries.has(match[2])) throw new Error('Release manifest has invalid or ambiguous entries.');
    entries.set(match[2], match[1]);
  }
  const installers = selectAssets([...entries.keys()], tag, suffixes).map(name => {
    asset(name);
    return { name, sha256: entries.get(name)! };
  });
  return { status: 'available' as const, currentVersion, tag, installers };
}

export async function withVerifiedReleaseInstaller(
  options: ReleaseCheckOptions,
  selection: ReleaseSelection,
  deliver: (file: string, size: number) => Promise<void>,
): Promise<void> {
  const release = await checkSignedRelease(options);
  if (release.status !== 'available' || release.tag !== selection.tag ||
      !release.installers.some(asset => asset.name === selection.name && asset.sha256 === selection.sha256)) {
    throw new ReleaseSelectionChanged('The selected installer changed. Check for updates again.');
  }

  const url = new URL(`${assetOrigin}/${repo}/releases/download/${release.tag}/${selection.name}`);
  const directory = await mkdtemp(join(tmpdir(), 'kin-update-'));
  const filename = join(directory, selection.name);
  const revoked = new AbortController();
  const signals = [AbortSignal.timeout(5 * 60_000), revoked.signal];
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const checkConsent = () => assertEgressAllowed(url.href, 'release_update', options.consent);
  const watchConsent = setInterval(() => {
    try { checkConsent(); } catch (error) { revoked.abort(error); }
  }, 250).unref();
  try {
    const handle = await open(filename, 'wx', 0o600);
    let size = 0;
    try {
      const hash = createHash('sha256');
      const response = await fetchReleaseAsset(url, signal, options, true);
      const length = response.headers.get('content-length');
      if (response.status !== 200 || !response.body || (length !== null && Number(length) > maxInstallerBytes)) {
        await response.body?.cancel();
        throw new Error('Release installer could not be downloaded within the size limit.');
      }
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          signal.throwIfAborted();
          checkConsent();
          if (done) break;
          size += value.length;
          if (size > maxInstallerBytes) throw new Error('Release installer exceeded its size limit.');
          hash.update(value);
          await handle.writeFile(value);
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
      if (!size || hash.digest('hex') !== selection.sha256) {
        throw new Error('Release installer did not match its signed SHA-256 checksum.');
      }
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    checkConsent();
    clearInterval(watchConsent);
    await deliver(filename, size);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearInterval(watchConsent);
    await rm(filename, { force: true });
    await rmdir(directory);
  }
}
