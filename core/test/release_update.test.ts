import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_EGRESS_CONSENT } from '../src/security/egress_policy.js';
import { checkSignedRelease } from '../src/security/release_update.js';

const tag = 'v0.1.5';
const repository = 'abhayzangir1/KIN';
const releaseApi = `https://api.github.com/repos/${repository}/releases/latest`;
const assetBase = `https://github.com/${repository}/releases/download/${tag}/`;
const cdn = 'https://release-assets.githubusercontent.com/fixture';
const installer = 'KIN_0.1.5_aarch64.dmg';
const checksum = '1'.repeat(64);
const manifest = Buffer.from(`${checksum}  ${installer}\n`);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = Buffer.from(publicKey.export({ format: 'pem', type: 'spki' }));

function fixture() {
  const assets = [installer, 'SHA256SUMS.txt', 'SHA256SUMS.txt.sig'].map(name => ({ name, browser_download_url: assetBase + name }));
  const release = { tag_name: tag, draft: false, prerelease: false, assets };
  const policy = { ...DEFAULT_EGRESS_CONSENT, masterEgressEnabled: true };
  const config = {
    signature: sign(null, manifest, privateKey),
    manifest: Buffer.from(manifest),
    redirect: cdn,
  };
  const fetcher = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    expect(init?.redirect).toBe('manual');
    expect(init?.signal?.aborted).toBe(false);
    switch (String(input)) {
      case releaseApi: return Response.json(release);
      case assetBase + 'SHA256SUMS.txt':
        return new Response(null, { status: 302, headers: { Location: config.redirect } });
      case cdn: return new Response(config.manifest);
      case assetBase + 'SHA256SUMS.txt.sig': return new Response(config.signature);
      default: throw new Error(`Unexpected fixture request: ${input}`);
    }
  });
  const readKey = vi.fn(async (): Promise<Uint8Array | undefined> => pem);
  const options = { consent: () => policy, fetcher, readKey, currentVersion: '0.1.4', platform: 'macos-arm64' };
  return { config, release, policy, fetcher, readKey, options };
}

describe('signed release discovery', () => {
  it('verifies a signed newer release and only returns the exact platform installer', async () => {
    const { options, fetcher } = fixture();
    await expect(checkSignedRelease(options)).resolves.toEqual({
      status: 'available', currentVersion: '0.1.4', tag, installers: [{ name: installer, sha256: checksum }],
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      releaseApi, assetBase + 'SHA256SUMS.txt', cdn, assetBase + 'SHA256SUMS.txt.sig',
    ]);
  });

  it.each(['disabled', 'missing key', 'unsupported platform'] as const)('makes zero requests when %s', async reason => {
    const { options, policy, readKey, fetcher } = fixture();
    if (reason === 'disabled') policy.masterEgressEnabled = false;
    if (reason === 'missing key') readKey.mockResolvedValue(undefined);
    if (reason === 'unsupported platform') options.platform = 'macos-x64';
    await expect(checkSignedRelease(options)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['0.1.5', '1.0.0'])('declines equal and older releases for current version %s', async currentVersion => {
    const { options, fetcher } = fixture();
    await expect(checkSignedRelease({ ...options, currentVersion })).resolves.toEqual({ status: 'no_update', currentVersion });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects altered manifests and an otherwise correctly signed record for the wrong release', async () => {
    const { options, config } = fixture();
    config.manifest = Buffer.from(`${checksum}  KIN_0.1.4_aarch64.dmg\n`);
    await expect(checkSignedRelease(options)).rejects.toThrow('invalid Ed25519 signature');
    config.signature = sign(null, config.manifest, privateKey);
    await expect(checkSignedRelease(options)).rejects.toThrow('Expected exactly one v0.1.5');
  });

  it('rejects an asset redirect outside GitHub and never contacts the destination', async () => {
    const { config, options, fetcher } = fixture();
    config.redirect = 'https://example.invalid/fixture';
    await expect(checkSignedRelease(options)).rejects.toThrow('outside GitHub');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('rejects ambiguous or replaced installer metadata even with a valid signed manifest', async () => {
    const { options, release } = fixture();
    release.assets[0].browser_download_url = 'https://example.invalid/fixture';
    await expect(checkSignedRelease(options)).rejects.toThrow('unexpected URL');
    release.assets[0].browser_download_url = assetBase + installer;
    release.assets.push(release.assets[0]);
    await expect(checkSignedRelease(options)).rejects.toThrow('ambiguous');
  });

  it('rechecks consent before requesting a redirected asset', async () => {
    const { options, policy, fetcher } = fixture();
    const realFetcher = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url, init) => {
      const response = await realFetcher(url, init);
      if (String(url) === assetBase + 'SHA256SUMS.txt') policy.masterEgressEnabled = false;
      return response;
    });
    await expect(checkSignedRelease(options)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('cancels an active request and does not fetch the signature after cancellation', async () => {
    const { options, fetcher } = fixture();
    const cancellation = new AbortController();
    const delegate = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url, init) => {
      if (String(url) === cdn) cancellation.abort();
      init?.signal?.throwIfAborted();
      return delegate(url, init);
    });
    await expect(checkSignedRelease({ ...options, signal: cancellation.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('bounds release metadata before parsing it or retrieving assets', async () => {
    const { options, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(new Response(Buffer.alloc(1024 * 1024 + 1)));
    await expect(checkSignedRelease(options)).rejects.toThrow('exceeded its size limit');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
