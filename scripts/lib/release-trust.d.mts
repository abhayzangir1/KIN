import type { KeyObject } from 'node:crypto';

export const platformAssets: ReadonlyMap<string, readonly (readonly string[])[]>;
export function selectAssets(filenames: readonly string[], tag: string, requiredSuffixes: readonly (readonly string[])[]): string[];
export function parseReleasePublicKey(bytes: Uint8Array): KeyObject;
export function verifyReleaseManifest(manifest: Uint8Array, signature: Uint8Array, key: KeyObject): void;
