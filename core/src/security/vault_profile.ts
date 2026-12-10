import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashLedgerRecord } from './ledger_hash.js';

interface LedgerRow {
  prev_hash: string | null;
  event_type: string;
  entity_type: string;
  entity_id: string;
  run_id: string | null;
  payload_json: string;
  created_at: number;
  record_hash: string;
}

function databaseNeedsVaultKey(file: string): boolean {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const tableExists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)');
    const storedTokens = [
      { table: 'managed_credentials', column: 'secret_hash' },
      { table: 'providers', column: 'api_key_ref' },
    ];
    for (const { table, column } of storedTokens) {
      if (tableExists.get(table) && columns.all(table).some(row => row.name === column) &&
        db.prepare(`SELECT 1 FROM ${table} WHERE ${column} GLOB 'vault:v[12]:*' LIMIT 1`).get()) return true;
    }

    if (!tableExists.get('event_journal') || !columns.all('event_journal').some(row => row.name === 'record_hash')) return false;
    const ledger = db.prepare(`SELECT prev_hash, event_type, entity_type, entity_id, run_id, payload_json, created_at, record_hash
      FROM event_journal WHERE record_hash IS NOT NULL AND record_hash != ''`);
    for (const result of ledger.iterate()) {
      const row = result as unknown as LedgerRow;
      const unsignedHash = hashLedgerRecord(row.prev_hash, row.event_type, row.entity_type, row.entity_id, row.run_id, row.payload_json, row.created_at);
      if (row.record_hash !== unsignedHash) return true;
    }
    return false;
  } finally {
    db.close();
  }
}

export function assertCanCreateProfileVault(dataDir: string, dbPath: string): void {
  let databaseUsesKey: boolean;
  try {
    databaseUsesKey = dbPath !== ':memory:' &&
      (databaseNeedsVaultKey(dbPath) || databaseNeedsVaultKey(`${dbPath}.pending_restore`));
  } catch (cause) {
    throw new Error('Vault key is missing and KIN could not check the existing database. Recover the original vault key or review the database before restarting.', { cause });
  }

  const browserProfiles = path.join(dataDir, '.kin', 'browser_profiles');
  const hasSavedCookies = fs.existsSync(browserProfiles) && fs.readdirSync(browserProfiles, { withFileTypes: true }).some(entry =>
    entry.isDirectory() && fs.lstatSync(path.join(browserProfiles, entry.name, 'cookies.json'), { throwIfNoEntry: false })
  );
  if (databaseUsesKey || hasSavedCookies) {
    throw new Error('Vault key is missing from a profile that already uses it. Recover the original vault.key or supply the original KIN_VAULT_KEY before restarting.');
  }
}
