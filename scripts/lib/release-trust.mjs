import { createPublicKey, verify } from 'node:crypto';

export const platformAssets = new Map([
  ['windows-x64', [['x64-setup.exe'], ['x64_en-US.msi', 'x64.msi']]],
  ['macos-arm64', [['aarch64.dmg']]],
  ['linux-x64', [['amd64.AppImage'], ['amd64.deb']]],
  ['linux-arm64', [['aarch64.AppImage'], ['arm64.deb']]],
]);

export function selectAssets(filenames, tag, requiredSuffixes) {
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

export function parseReleasePublicKey(bytes) {
  if (!Buffer.from(bytes).toString('utf8').startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('The release trust key must be a public key PEM.');
  }
  const key = createPublicKey(Buffer.from(bytes));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release public key must use Ed25519.');
  return key;
}

export function verifyReleaseManifest(manifest, signature, key) {
  if (signature.length !== 64 || !verify(null, manifest, key, signature)) {
    throw new Error('Release checksum manifest has an invalid Ed25519 signature.');
  }
}
