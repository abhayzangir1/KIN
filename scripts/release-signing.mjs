import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const releasePublicKeyPath = new URL('./release-signing.pub', import.meta.url);
const signatureBytes = 64;

async function readPublicKey(file) {
  const bytes = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('The release trust key is missing. Commit the Ed25519 public key at scripts/release-signing.pub.');
  });
  if (!bytes.toString('utf8').startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('The release trust key must be a public key PEM.');
  }
  const key = createPublicKey(bytes);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release public key must use Ed25519.');
  return key;
}

export async function verifyReleaseSignature(manifest, signature, publicKeyFile = releasePublicKeyPath) {
  const key = await readPublicKey(publicKeyFile);
  if (signature.length !== signatureBytes || !verify(null, manifest, key, signature)) {
    throw new Error('Release checksum manifest has an invalid Ed25519 signature.');
  }
}

export async function signReleaseManifest(file, encodedPrivateKey, publicKeyFile = releasePublicKeyPath) {
  if (!encodedPrivateKey) throw new Error('Set the KIN_RELEASE_SIGNING_KEY secret to the base64-encoded Ed25519 private key PEM.');
  let key;
  try {
    key = createPrivateKey(Buffer.from(encodedPrivateKey, 'base64'));
  } catch {
    throw new Error('The release signing secret is not a valid private key.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release private key must use Ed25519.');
  const manifest = await readFile(file);
  if (!manifest.length) throw new Error('Cannot sign an empty release checksum manifest.');
  const signature = sign(null, manifest, key);
  await verifyReleaseSignature(manifest, signature, publicKeyFile);
  await writeFile(`${file}.sig`, signature, { flag: 'wx' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [argument] = process.argv.slice(2);
  if (argument === '--check-key') await readPublicKey(releasePublicKeyPath);
  else if (argument) await signReleaseManifest(argument, process.env.KIN_RELEASE_SIGNING_KEY);
  else throw new Error('Usage: node scripts/release-signing.mjs MANIFEST or --check-key');
}
