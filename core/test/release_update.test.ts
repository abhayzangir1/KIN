import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_EGRESS_CONSENT } from '../src/security/egress_policy.js';
import { checkSignedRelease, withVerifiedReleaseInstaller } from '../src/security/release_update.js';

const { sea } = vi.hoisted(() => ({ sea: { isSea: vi.fn(() => false), getAsset: vi.fn() } }));
vi.mock('node:sea', () => sea);

const tag = 'v0.1.5';
const repository = 'abhayzangir1/KIN';
const releaseApi = `https://api.github.com/repos/${repository}/releases/latest`;
const assetBase = `https://github.com/${repository}/releases/download/${tag}/`;
const cdn = 'https://release-assets.githubusercontent.com/fixture';
const installer = 'KIN_0.1.5_aarch64.dmg';
const installerBytes = Buffer.from('synthetic installer bytes');
const checksum = createHash('sha256').update(installerBytes).digest('hex');
const manifest = Buffer.from(`${checksum}  ${installer}\n`);
const selection = { tag, name: installer, sha256: checksum };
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
    installer: () => new Response(installerBytes),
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
      case assetBase + installer: return config.installer();
      default: throw new Error(`Unexpected fixture request: ${input}`);
    }
  });
  const readKey = vi.fn(async (): Promise<Uint8Array | undefined> => pem);
  const options = { consent: () => policy, fetcher, readKey, currentVersion: '0.1.4', platform: 'macos-arm64' };
  return { config, release, policy, fetcher, readKey, options };
}

describe('signed release discovery', () => {
  it('uses the embedded release key and treats only the missing-asset error as unconfigured', async () => {
    const { options, fetcher } = fixture();
    const request = { ...options, readKey: undefined };
    sea.isSea.mockReturnValue(true);
    try {
      sea.getAsset.mockImplementation(() => { throw Object.assign(new Error('Missing asset'), { code: 'ERR_SINGLE_EXECUTABLE_APPLICATION_ASSET_NOT_FOUND' }); });
      await expect(checkSignedRelease(request)).rejects.toThrow('does not have a trusted release signing key');
      expect(fetcher).not.toHaveBeenCalled();

      sea.getAsset.mockImplementation(() => { throw new Error('Unexpected SEA failure'); });
      await expect(checkSignedRelease(request)).rejects.toThrow('Unexpected SEA failure');
      expect(fetcher).not.toHaveBeenCalled();

      sea.getAsset.mockReturnValue(Uint8Array.from(pem).buffer);
      await expect(checkSignedRelease(request)).resolves.toMatchObject({ status: 'available', tag });
      expect(sea.getAsset).toHaveBeenLastCalledWith('release-signing.pub');
    } finally {
      sea.isSea.mockReturnValue(false);
      sea.getAsset.mockReset();
    }
  });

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

describe('signed installer download', () => {
  it('hands off the verified bytes and removes the temporary file even when delivery fails', async () => {
    const { options } = fixture();
    for (const fail of [false, true]) {
      let delivered = '';
      const download = withVerifiedReleaseInstaller(options, selection, async (file, size) => {
        delivered = file;
        expect(size).toBe(installerBytes.length);
        expect(await readFile(file)).toEqual(installerBytes);
        if (fail) throw new Error('Delivery interrupted');
      });
      if (fail) await expect(download).rejects.toThrow('Delivery interrupted');
      else await expect(download).resolves.toBeUndefined();
      await expect(stat(delivered)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('requires fresh consent and the exact selection from the verified manifest', async () => {
    const { options, policy, fetcher } = fixture();
    const deliver = vi.fn(async () => {});
    policy.masterEgressEnabled = false;
    await expect(withVerifiedReleaseInstaller(options, selection, deliver)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(fetcher).not.toHaveBeenCalled();
    policy.masterEgressEnabled = true;
    await expect(withVerifiedReleaseInstaller(options, { ...selection, sha256: '0'.repeat(64) }, deliver)).rejects.toThrow('selected installer changed');
    expect(fetcher.mock.calls.map(([url]) => String(url))).not.toContain(assetBase + installer);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    ['tampered', () => new Response('different bytes')],
    ['partial', () => new Response(installerBytes, { status: 206 })],
    ['oversized', () => new Response(installerBytes, { headers: { 'Content-Length': String(256 * 1024 * 1024 + 1) } })],
  ])('never hands off %s content', async (_reason, respond) => {
    const { config, options } = fixture();
    config.installer = respond;
    const deliver = vi.fn(async () => {});
    await expect(withVerifiedReleaseInstaller(options, selection, deliver)).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'revoke'])('interrupts a stalled installer stream on %s', async action => {
    const { options, policy, fetcher } = fixture();
    const delegate = fetcher.getMockImplementation()!;
    const cancellation = new AbortController();
    const deliver = vi.fn(async () => {});
    fetcher.mockImplementation(async (url, init) => {
      if (String(url) !== assetBase + installer) return delegate(url, init);
      return new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
          if (action === 'cancel') cancellation.abort();
          else policy.masterEgressEnabled = false;
        },
      }));
    });
    const download = withVerifiedReleaseInstaller({ ...options, signal: cancellation.signal }, selection, deliver);
    if (action === 'cancel') await expect(download).rejects.toMatchObject({ name: 'AbortError' });
    else await expect(download).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(deliver).not.toHaveBeenCalled();
  });
});
