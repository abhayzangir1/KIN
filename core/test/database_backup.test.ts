import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyPendingRestore, maxRestoreBytes, stageRestoreSnapshot } from '../src/storage/database_backup.js';
import { KinDatabase } from '../src/storage/db.js';
import { MigrationRunner } from '../src/storage/migration_runner.js';
import { isSensitivePattern } from '../src/security/path_jail.js';

const tempRoot = fs.realpathSync(tmpdir());

async function* upload(bytes: Buffer) {
  yield bytes.subarray(0, 9);
  yield bytes.subarray(9);
}

describe('SQLite snapshot staging and restart', () => {
  let profile: string;
  let database: string;
  let pending: string;
  let fixture: Buffer;

  beforeEach(() => {
    profile = fs.mkdtempSync(path.join(tempRoot, 'kin-restore-test-'));
    database = path.join(profile, 'existing.sqlite');
    pending = `${database}.pending_restore`;
    const snapshot = path.join(profile, 'download.sqlite');
    const db = new KinDatabase(database);
    try {
      new MigrationRunner(db).runMigrations();
      db.exec("CREATE TABLE restore_marker (value TEXT); INSERT INTO restore_marker VALUES ('in snapshot')");
      db.execute('VACUUM INTO ?', snapshot);
      db.exec("UPDATE restore_marker SET value = 'live data'");
    } finally {
      db.close();
    }
    fixture = fs.readFileSync(snapshot);
  });

  afterEach(() => {
    const target = fs.realpathSync(profile);
    expect(path.dirname(target)).toBe(tempRoot);
    expect(path.basename(target)).toMatch(/^kin-restore-test-/);
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });

  function readMarker(filename: string) {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      return db.prepare('SELECT value FROM restore_marker').get()?.value;
    } finally {
      db.close();
    }
  }

  function recoverySnapshots(): string[] {
    return fs.readdirSync(profile).filter(name => name.startsWith('kin_storage.sqlite.pre-restore-')).map(name =>
      path.join(profile, name, 'kin_storage.sqlite'));
  }

  it('preserves a staged snapshot through invalid, interrupted, and oversized uploads', async () => {
    await stageRestoreSnapshot(database, upload(fixture));
    await expect(stageRestoreSnapshot(database, upload(Buffer.alloc(120)))).rejects.toMatchObject({ status: 400 });
    async function* interrupted() {
      yield fixture.subarray(0, 100);
      throw new Error('upload interrupted');
    }
    await expect(stageRestoreSnapshot(database, interrupted())).rejects.toThrow('upload interrupted');
    async function* oversized() {
      // Reject on byte count before trying to write the oversized chunk.
      yield Buffer.allocUnsafe(maxRestoreBytes + 1);
    }
    await expect(stageRestoreSnapshot(database, oversized())).rejects.toMatchObject({ status: 413 });
    expect(fs.readFileSync(pending).equals(fixture)).toBe(true);
    expect(fs.readdirSync(profile).some(name => name.startsWith('.kin-restore-'))).toBe(false);
    expect(readMarker(database)).toBe('live data');
  });

  it('preserves the prior database when restoring and can restore the recovery snapshot', async () => {
    await stageRestoreSnapshot(database, upload(fixture));
    expect(readMarker(database)).toBe('live data');
    const restarted = new KinDatabase(database);
    try {
      expect(restarted.queryOne('SELECT value FROM restore_marker')?.value).toBe('in snapshot');
      expect(fs.existsSync(pending)).toBe(false);
    } finally {
      restarted.close();
    }
    const snapshots = recoverySnapshots();
    expect(snapshots).toHaveLength(1);
    const [recovery] = snapshots;
    expect(readMarker(recovery)).toBe('live data');
    expect(isSensitivePattern(path.dirname(recovery))).toBe(true);
    expect(isSensitivePattern(recovery)).toBe(true);
    expect(isSensitivePattern(`${recovery}.preparing-journal`)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(recovery)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(recovery).mode & 0o777).toBe(0o600);
    }

    await stageRestoreSnapshot(database, upload(fs.readFileSync(recovery)));
    applyPendingRestore(database);
    expect(readMarker(database)).toBe('live data');
    expect(readMarker(recovery)).toBe('live data');
    expect(recoverySnapshots().map(readMarker).sort()).toEqual(['in snapshot', 'live data']);
  });

  it('preserves both files when the staged snapshot is corrupt', async () => {
    await stageRestoreSnapshot(database, upload(fixture));
    fs.truncateSync(pending, 100);
    expect(() => applyPendingRestore(database)).toThrow('Staged SQLite snapshot failed verification');
    expect(readMarker(database)).toBe('live data');
    expect(fs.statSync(pending).size).toBe(100);
    expect(recoverySnapshots()).toEqual([]);
  });

  it('keeps the snapshot staged while another connection writes to the live database', async () => {
    await stageRestoreSnapshot(database, upload(fixture));
    const writer = new DatabaseSync(database);
    try {
      writer.exec("BEGIN IMMEDIATE; UPDATE restore_marker SET value = 'in-flight change'");
      expect(() => applyPendingRestore(database)).toThrow(/locked|busy|checkpoint/i);
      writer.exec('COMMIT');
    } finally {
      writer.close();
    }
    expect(readMarker(database)).toBe('in-flight change');
    expect(fs.readFileSync(pending).equals(fixture)).toBe(true);
    expect(recoverySnapshots()).toEqual([]);
  });

  it('keeps both files intact when the live database has another filesystem link', async () => {
    await stageRestoreSnapshot(database, upload(fixture));
    const linked = path.join(profile, 'linked.sqlite');
    fs.linkSync(database, linked);
    expect(() => applyPendingRestore(database)).toThrow('live database must be a regular file');
    expect(readMarker(linked)).toBe('live data');
    expect(fs.readFileSync(pending).equals(fixture)).toBe(true);
    expect(recoverySnapshots()).toEqual([]);
  });
});
