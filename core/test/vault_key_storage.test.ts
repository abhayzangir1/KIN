import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventLedger } from '../src/security/event_ledger.js';
import { hashLedgerRecord } from '../src/security/ledger_hash.js';
import { SecretVault } from '../src/security/secret_vault.js';
import { assertCanCreateProfileVault } from '../src/security/vault_profile.js';
import { CoreServer } from '../src/server/core_server.js';
import { KinDatabase } from '../src/storage/db.js';
import { MigrationRunner } from '../src/storage/migration_runner.js';

describe('Account-protected vault key persistence', () => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  let dir: string;
  let file: string;

  beforeEach(() => {
    SecretVault.resetInstance();
    dir = fs.mkdtempSync(path.join(tempRoot, 'kin-vault-'));
    const profile = path.join(dir, 'profile-ü');
    fs.mkdirSync(profile);
    file = path.join(profile, 'vault.key');
  });

  afterEach(() => {
    SecretVault.resetInstance();
    vi.unstubAllEnvs();
    const target = fs.realpathSync(dir);
    expect(path.dirname(target)).toBe(tempRoot);
    expect(path.basename(target)).toMatch(/^kin-vault-/);
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });

  it('persists one key and reopens protected credentials', () => {
    const vault = new SecretVault({ keyFilePath: file });
    const stored = fs.readFileSync(file, 'utf8');
    if (process.platform === 'win32') {
      expect(stored).toMatch(/^kin-dpapi:v1:[A-Za-z0-9+/]+=*$/);
      expect(stored).not.toContain(vault.getMasterKey().toString('hex'));
    } else {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    const token = vault.encrypt('credential fixture');
    const reopened = new SecretVault({ keyFilePath: file });
    expect(reopened.decrypt(token)).toBe('credential fixture');
    expect(fs.readFileSync(file, 'utf8')).toBe(stored);
    if (process.platform === 'win32') {
      const wrapped = `${stored.slice(0, 32)}\r\n${stored.slice(32)}`;
      fs.writeFileSync(file, wrapped);
      expect(new SecretVault({ keyFilePath: file }).decrypt(token)).toBe('credential fixture');
      const damaged = `${stored}\r\n!`;
      fs.writeFileSync(file, damaged);
      expect(() => new SecretVault({ keyFilePath: file })).toThrow('Windows could not unlock the vault key');
      expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
    }
  });

  it('preserves existing AES credentials and ledger signatures through legacy-key migration', () => {
    const key = randomBytes(32).toString('hex');
    fs.writeFileSync(file, `${key}\r\n`, { mode: 0o600 });
    const oldVault = SecretVault.getInstance({ masterKey: key });
    const token = oldVault.encrypt('old credential fixture');
    const db = new KinDatabase(':memory:');
    try {
      new MigrationRunner(db).runMigrations();
      const ledger = EventLedger.initialize(db);
      ledger.record({ eventType: 'TEST_EVENT', entityType: 'vault', entityId: 'fixture', payload: { operation: 'seed' } });
      SecretVault.resetInstance();
      const migrated = SecretVault.getInstance({ keyFilePath: file });
      expect(migrated.decrypt(token)).toBe('old credential fixture');
      expect(migrated.getMasterKey().toString('hex')).toBe(key);
      expect(ledger.verifyChainIntegrity().valid).toBe(true);
      if (process.platform === 'win32') expect(fs.readFileSync(file, 'utf8')).toMatch(/^kin-dpapi:v1:/);
      expect(fs.readdirSync(path.dirname(file))).toEqual(['vault.key']);
    } finally {
      db.close();
    }
  });

  it('preserves legacy passphrase-backed credentials without protecting empty key files', () => {
    const passphrase = 'a legacy passphrase, with ünicode';
    const oldVault = new SecretVault({ masterKey: passphrase });
    const token = oldVault.encrypt('v2 credential fixture');
    fs.writeFileSync(file, passphrase, { mode: 0o600 });
    expect(new SecretVault({ keyFilePath: file }).decrypt(token)).toBe('v2 credential fixture');
    fs.writeFileSync(file, '');
    expect(() => new SecretVault({ keyFilePath: file })).toThrow('Vault key file is empty');
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });

  it('fails closed on a corrupt Windows record and leaves it intact', () => {
    const corrupt = 'kin-dpapi:v1:AAAA';
    fs.writeFileSync(file, corrupt, { mode: 0o600 });
    const dbPath = path.join(path.dirname(file), 'kin_storage.sqlite');
    vi.stubEnv('KIN_DATA_DIR', path.dirname(file));
    expect(() => new CoreServer({ port: 0, dbPath })).toThrow(
      process.platform === 'win32'
        ? /could not unlock the vault key\..*DPAPI status: 0x[0-9A-F]{8}\.$/
        : 'Windows data protection provider'
    );
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['vault.key']);
  });

  it.each(['live database', 'pending restore'])('protects encrypted credentials in the %s when the key is missing', (source) => {
    const dataDir = path.dirname(file);
    vi.stubEnv('KIN_DATA_DIR', dataDir);
    const dbPath = path.join(dataDir, 'kin_storage.sqlite');
    const storedDb = source === 'live database' ? dbPath : `${dbPath}.pending_restore`;
    const originalKey = randomBytes(32).toString('hex');
    const originalVault = new SecretVault({ masterKey: originalKey });
    const db = new KinDatabase(storedDb);
    const credential = originalVault.encrypt('saved credential');
    const timestamp = Date.now();
    try {
      new MigrationRunner(db).runMigrations();
      db.execute(`INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, created_at, updated_at)
        VALUES ('fixture', 'openrouter', 'fixture', ?, ?, ?)`, credential, timestamp, timestamp);
    } finally {
      db.close();
    }

    const snapshot = fs.readFileSync(storedDb);
    expect(() => new CoreServer({ port: 0, dbPath, requireIpcAuth: true })).toThrow('Vault key is missing from a profile that already uses it');
    expect(fs.readFileSync(storedDb).equals(snapshot)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'ipc_auth.token'))).toBe(false);

    vi.stubEnv('KIN_VAULT_KEY', originalKey);
    const recovered = new CoreServer({ port: 0, dbPath });
    try {
      const row = recovered.getDatabase().queryOne<{ secret_hash: string }>("SELECT secret_hash FROM managed_credentials WHERE id = 'fixture'");
      expect(SecretVault.getInstance().decrypt(row!.secret_hash)).toBe('saved credential');
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      recovered.getDatabase().close();
    }
  });

  it('requires the original key for a profile with a signed ledger and no provider credentials', () => {
    const dataDir = path.dirname(file);
    vi.stubEnv('KIN_DATA_DIR', dataDir);
    SecretVault.getInstance({ masterKey: randomBytes(32) });
    const dbPath = path.join(dataDir, 'kin_storage.sqlite');
    const db = new KinDatabase(dbPath);
    try {
      new MigrationRunner(db).runMigrations();
      EventLedger.initialize(db).record({ eventType: 'TEST_EVENT', entityType: 'vault', entityId: 'fixture', payload: {} });
    } finally {
      db.close();
      SecretVault.resetInstance();
    }
    expect(() => new CoreServer({ port: 0, dbPath })).toThrow('Vault key is missing from a profile that already uses it');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('requires the original key when saved browser cookies are the only persisted secret', () => {
    const dataDir = path.dirname(file);
    vi.stubEnv('KIN_DATA_DIR', dataDir);
    const browserProfile = path.join(dataDir, '.kin', 'browser_profiles', 'fixture');
    fs.mkdirSync(browserProfile, { recursive: true });
    const cookies = path.join(browserProfile, 'cookies.json');
    const encrypted = new SecretVault({ masterKey: randomBytes(32) }).encrypt('[]');
    fs.writeFileSync(cookies, encrypted);

    expect(() => new CoreServer({ port: 0, dbPath: ':memory:' })).toThrow('Vault key is missing from a profile that already uses it');
    expect(fs.readFileSync(cookies, 'utf8')).toBe(encrypted);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('checks signed ledger records after a full page without rounding large SQLite row IDs', () => {
    const dataDir = path.dirname(file);
    const dbPath = path.join(dataDir, 'kin_storage.sqlite');
    const unsigned = hashLedgerRecord(null, 'TEST_EVENT', 'vault', 'fixture', null, '{}', 0);
    const signed = hashLedgerRecord(null, 'TEST_EVENT', 'vault', 'fixture', null, '{}', 0, randomBytes(32));
    const fixture = new KinDatabase(dbPath);
    try {
      new MigrationRunner(fixture).runMigrations();
      fixture.exec(`
        WITH RECURSIVE fixture(id) AS (
          VALUES (9007199254740993)
          UNION ALL SELECT id + 1 FROM fixture WHERE id < 9007199254741292
        )
        INSERT INTO event_journal (id, event_type, entity_type, entity_id, payload_json, record_hash, created_at)
        SELECT id, 'TEST_EVENT', 'vault', 'fixture', '{}', '${unsigned}', 0 FROM fixture;
      `);
      expect(() => assertCanCreateProfileVault(dataDir, dbPath)).not.toThrow();
      fixture.exec(`
        INSERT INTO event_journal (id, event_type, entity_type, entity_id, payload_json, record_hash, created_at)
        VALUES (9007199254741293, 'TEST_EVENT', 'vault', 'fixture', '{}', '${signed}', 0)
      `);
      expect(() => assertCanCreateProfileVault(dataDir, dbPath)).toThrow('Vault key is missing from a profile that already uses it');
      expect(fs.existsSync(file)).toBe(false);
      expect(fixture.queryOne('PRAGMA journal_mode = DELETE')).toEqual({ journal_mode: 'delete' });
    } finally {
      fixture.close();
    }
  });

  it('cannot approve a replacement vault key when a legacy database shadows the scan cursor', () => {
    const dataDir = path.dirname(file);
    const dbPath = path.join(dataDir, 'kin_storage.sqlite');
    const db = new KinDatabase(dbPath);
    try {
      db.exec('CREATE TABLE event_journal (_rowid_ TEXT, record_hash TEXT)');
      expect(() => assertCanCreateProfileVault(dataDir, dbPath)).toThrow('KIN could not check the existing database');
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('keeps an orphaned staged key available for recovery', () => {
    const staged = `${file}.next`;
    fs.writeFileSync(staged, randomBytes(32).toString('hex'), { mode: 0o600 });
    const saved = fs.readFileSync(staged);
    expect(() => new SecretVault({ keyFilePath: file })).toThrow('Vault key is missing while a staged key exists');
    expect(fs.readFileSync(staged).equals(saved)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });
});
