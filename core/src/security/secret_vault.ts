// ============================================================================
// KIN SECRET VAULT
// AES-256-GCM credential encryption with account-protected keys on Windows.
// Encrypts managed credentials stored at rest in SQLite.
// ============================================================================

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDataDirectory } from '../storage/data_directory.js';
import { decodeVaultKey, encodeVaultKey, publishVaultKeyFile, readVaultKeyFile } from './vault_key_storage.js';

export interface SecretVaultOptions {
  masterKey?: string | Buffer;
  keyFilePath?: string;
  beforeKeyCreation?: () => void;
}

export class SecretVault {
  private static instance: SecretVault | null = null;
  private masterKey: Buffer;
  private legacyMasterKey?: Buffer;
  private keyFilePath: string;
  private readonly usesKeyFile: boolean;
  private keyRing: Buffer[] = [];
  private passphraseRaw?: string;
  private rawBufferKey?: Buffer;

  constructor(options?: SecretVaultOptions) {
    this.usesKeyFile = !options?.masterKey && !process.env.KIN_VAULT_KEY;
    const cwd = process.cwd();
    const dataDir = getDataDirectory();
    const dataKeyPath = path.resolve(dataDir, 'vault.key');
    const homeDir = process.env.USERPROFILE || process.env.HOME || process.env.APPDATA || cwd;
    const homeKeyPath = path.resolve(homeDir, '.kin', 'vault.key');
    const localKeyPath = path.resolve(cwd, '.kin', 'vault.key');

    if (options?.keyFilePath) {
      this.keyFilePath = options.keyFilePath;
    } else if (process.env.KIN_DATA_DIR && process.env.KIN_DATA_DIR.trim().length > 0) {
      this.keyFilePath = dataKeyPath;
    } else if (fs.existsSync(homeKeyPath)) {
      this.keyFilePath = homeKeyPath;
    } else if (fs.existsSync(dataKeyPath)) {
      this.keyFilePath = dataKeyPath;
    } else if (fs.existsSync(localKeyPath)) {
      this.keyFilePath = localKeyPath;
    } else {
      this.keyFilePath = dataKeyPath;
    }

    if (options?.masterKey) {
      if (Buffer.isBuffer(options.masterKey)) {
        if (options.masterKey.length === 32) {
          this.masterKey = options.masterKey;
        } else {
          this.rawBufferKey = Buffer.from(options.masterKey);
          this.legacyMasterKey = crypto.createHash('sha256').update(options.masterKey).digest();
          this.masterKey = crypto.scryptSync(options.masterKey, 'kin-vault-salt-v1', 32, { N: 16384, r: 8, p: 1 });
        }
      } else {
        this.masterKey = this.deriveKeyFromString(options.masterKey);
      }
    } else if (process.env.KIN_VAULT_KEY) {
      this.masterKey = this.deriveKeyFromString(process.env.KIN_VAULT_KEY);
    } else {
      this.masterKey = this.loadOrGenerateKeyFile(this.keyFilePath, options?.beforeKeyCreation);
    }

    if (this.usesKeyFile) {
      const staged = this.loadKeyMaterial(this.keyFilePath + '.next', false);
      if (staged !== undefined) {
        if (!/^[0-9a-fA-F]{64}$/.test(staged)) throw new Error('Staged vault key is invalid.');
        this.keyRing.push(Buffer.from(staged, 'hex'));
      }
    }
  }

  public static getInstance(options?: SecretVaultOptions): SecretVault {
    if (!SecretVault.instance) {
      SecretVault.instance = new SecretVault(options);
    }
    return SecretVault.instance;
  }

  public static resetInstance(): void {
    SecretVault.instance = null;
  }

  public getKeyFilePath(): string {
    return this.keyFilePath;
  }

  public getMasterKey(): Buffer {
    return this.masterKey;
  }

  private deriveKeyFromString(rawKey: string): Buffer {
    const trimmed = rawKey.trim();
    if (!trimmed) throw new Error('Vault key material is empty.');
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    this.passphraseRaw = trimmed;
    this.legacyMasterKey = crypto.createHash('sha256').update(trimmed, 'utf-8').digest();
    return crypto.scryptSync(trimmed, 'kin-vault-salt-v1', 32, { N: 16384, r: 8, p: 1 });
  }

  private loadOrGenerateKeyFile(filePath: string, beforeKeyCreation?: () => void): Buffer {
    const material = this.loadKeyMaterial(filePath, true, beforeKeyCreation);
    if (material === undefined) throw new Error('Vault key is missing.');
    return this.deriveKeyFromString(material);
  }

  private loadKeyMaterial(filePath: string, create: boolean, beforeKeyCreation?: () => void): string | undefined {
    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = readVaultKeyFile(filePath);
      if (!previous) {
        if (!create) return undefined;
        if (fs.lstatSync(filePath + '.next', { throwIfNoEntry: false })) {
          throw new Error('Vault key is missing while a staged key exists. Recover the original vault key before restarting.');
        }
        beforeKeyCreation?.();
        const generated = crypto.randomBytes(32).toString('hex');
        if (publishVaultKeyFile(filePath, encodeVaultKey(generated))) return generated;
        continue;
      }
      const { material, needsProtection } = decodeVaultKey(previous);
      if (!needsProtection || publishVaultKeyFile(filePath, encodeVaultKey(material), previous)) return material;
    }
    throw new Error('Vault key changed during startup. Close other KIN instances and retry.');
  }

  /**
   * Encrypts plaintext string using AES-256-GCM.
   * Returns a versioned vault token: vault:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>
   */
  public encrypt(plaintext: string): string {
    if (typeof plaintext !== 'string') {
      throw new Error('Plaintext must be a string');
    }

    if (this.isEncrypted(plaintext)) {
      return plaintext; // Already encrypted
    }

    const kdfInput = this.passphraseRaw ?? this.rawBufferKey;
    if (kdfInput) {
      const salt = crypto.randomBytes(16);
      const derivedKey = crypto.scryptSync(kdfInput, salt, 32, { N: 16384, r: 8, p: 1 });
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
      const authTag = cipher.getAuthTag();
      return `vault:v2:${salt.toString('hex')}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);

    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf-8'),
      cipher.final(),
    ]);

    const authTag = cipher.getAuthTag();

    return `vault:v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  /**
   * Decrypts a vault ciphertext token.
   * If the input is not encrypted with the vault prefix, transparently returns it unchanged.
   */
  public decrypt(ciphertext: string): string {
    if (!ciphertext || typeof ciphertext !== 'string') {
      return '';
    }

    if (!this.isEncrypted(ciphertext)) {
      return ciphertext; // Transparent backward-compatibility for plaintext credentials
    }

    const parts = ciphertext.split(':');
    if (parts[0] === 'vault' && parts[1] === 'v2' && parts.length === 6) {
      const salt = Buffer.from(parts[2], 'hex');
      const iv = Buffer.from(parts[3], 'hex');
      const authTag = Buffer.from(parts[4], 'hex');
      const encryptedText = Buffer.from(parts[5], 'hex');
      const kdfInput = this.passphraseRaw ?? this.rawBufferKey;
      if (!kdfInput) {
        throw new Error('vault:v2 token requires a string passphrase or non-32-byte Buffer master key');
      }
      const derivedKey = crypto.scryptSync(kdfInput, salt, 32, { N: 16384, r: 8, p: 1 });
      const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(encryptedText), decipher.final()]).toString('utf-8');
    }

    if (parts.length !== 5 || parts[0] !== 'vault' || parts[1] !== 'v1') {
      throw new Error('Invalid vault token format');
    }

    const ivHex = parts[2];
    const tagHex = parts[3];
    const cipherHex = parts[4];

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const encryptedText = Buffer.from(cipherHex, 'hex');

    const tryDecrypt = (key: Buffer): string => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([
        decipher.update(encryptedText),
        decipher.final(),
      ]);
      return decrypted.toString('utf-8');
    };

    try {
      return tryDecrypt(this.masterKey);
    } catch (err) {
      for (const candidate of this.keyRing) {
        try {
          return tryDecrypt(candidate);
        } catch { /* continue candidate check */ }
      }
      if (this.legacyMasterKey) {
        try {
          return tryDecrypt(this.legacyMasterKey);
        } catch (err) { console.debug("[secret_vault] Suppressed exception in catch block:", err); }
      }
      throw err;
    }
  }

  /**
   * Checks whether a given string is a valid vault ciphertext token.
   */
  public isEncrypted(value: string): boolean {
    return typeof value === 'string' && (value.startsWith('vault:v1:') || value.startsWith('vault:v2:'));
  }

  public stageNextKey(newKey?: Buffer): string {
    if (!this.usesKeyFile || this.passphraseRaw) throw new Error('Staging requires a file-backed random vault key.');
    const nextKeyPath = this.keyFilePath + '.next';
    const keyBuf = newKey || crypto.randomBytes(32);
    if (keyBuf.length !== 32) throw new Error('Staged vault key must be 32 bytes.');
    const hex = keyBuf.toString('hex');
    if (!publishVaultKeyFile(nextKeyPath, encodeVaultKey(hex))) throw new Error('A staged vault key already exists.');
    this.keyRing.unshift(Buffer.from(keyBuf));
    return hex;
  }

  public promoteStagedKey(): boolean {
    if (!this.usesKeyFile || this.passphraseRaw) throw new Error('Promotion requires a file-backed random vault key.');
    const nextKeyPath = this.keyFilePath + '.next';
    const staged = this.loadKeyMaterial(nextKeyPath, false);
    if (staged === undefined) return false;
    if (!/^[0-9a-fA-F]{64}$/.test(staged)) throw new Error('Staged vault key is invalid.');
    const current = readVaultKeyFile(this.keyFilePath);
    if (!current || decodeVaultKey(current).material.toLowerCase() !== this.masterKey.toString('hex') ||
      !publishVaultKeyFile(this.keyFilePath, encodeVaultKey(staged), current)) {
      throw new Error('The active vault key changed before promotion.');
    }
    this.keyRing.unshift(this.masterKey);
    this.masterKey = Buffer.from(staged, 'hex');
    fs.unlinkSync(nextKeyPath);
    return true;
  }
}
