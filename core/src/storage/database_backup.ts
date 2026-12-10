import * as fs from 'node:fs/promises';
import { existsSync, lstatSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const maxRestoreBytes = 256 * 1024 * 1024;
const sqliteHeader = Buffer.from('SQLite format 3\0');

export class RestoreUploadError extends Error {
  constructor(message: string, readonly status: 400 | 413) {
    super(message);
  }
}

export function verifyRestoreSnapshot(file: string): void {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const check = db.prepare('PRAGMA integrity_check(1)').get();
    if (check?.integrity_check !== 'ok') throw new RestoreUploadError('SQLite integrity check failed', 400);
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'");
    for (const name of ['workspaces', 'projects', 'agent_runs']) {
      if (!table.get(name)) throw new RestoreUploadError(`Incompatible SQLite database: missing required KIN table '${name}'`, 400);
    }
  } finally {
    db.close();
  }
}

export function applyPendingRestore(dbPath: string): void {
  const pending = `${dbPath}.pending_restore`;
  const entry = lstatSync(pending, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('Staged restore must be a regular SQLite snapshot.');
  try {
    verifyRestoreSnapshot(pending);
  } catch (err) {
    throw new Error('Staged SQLite snapshot failed verification. Move it out of the data directory before restarting.', { cause: err });
  }

  // Checkpoint and exit WAL mode before replacing the database. SQLite needs
  // an exclusive lock for the mode change, so an active connection can block a restore.
  if (existsSync(dbPath)) {
    const current = new DatabaseSync(dbPath);
    try {
      const mode = current.prepare('PRAGMA journal_mode = DELETE').get();
      if (mode?.journal_mode !== 'delete') throw new Error('Could not checkpoint the active database for restore.');
    } finally {
      current.close();
    }
  }
  if (existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)) {
    throw new Error('SQLite journal files are still present. Close other KIN instances before restoring.');
  }
  renameSync(pending, dbPath);
}

export async function stageRestoreSnapshot(dbPath: string, chunks: AsyncIterable<Buffer>): Promise<void> {
  const scratch = await fs.mkdtemp(path.join(path.dirname(dbPath), '.kin-restore-'));
  const temporary = path.join(scratch, 'snapshot.sqlite');
  try {
    const handle = await fs.open(temporary, 'wx+', 0o600);
    try {
      let received = 0;
      for await (const chunk of chunks) {
        received += chunk.length;
        if (received > maxRestoreBytes) throw new RestoreUploadError('Backup file exceeds 256MB limit', 413);
        await handle.writeFile(chunk);
      }
      const header = Buffer.alloc(sqliteHeader.length);
      await handle.read(header, 0, header.length, 0);
      if (received < 100 || !header.equals(sqliteHeader)) {
        throw new RestoreUploadError('Invalid SQLite database file header', 400);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      verifyRestoreSnapshot(temporary);
    } catch (err) {
      if (err instanceof RestoreUploadError) throw err;
      throw new RestoreUploadError('Could not read the SQLite backup', 400);
    }

    // Place the complete copy beside the live database in one rename on the same filesystem.
    await fs.rename(temporary, `${dbPath}.pending_restore`);
  } finally {
    try {
      for (const suffix of ['', '-wal', '-shm']) await fs.rm(temporary + suffix, { force: true });
      await fs.rmdir(scratch);
    } catch (err) {
      console.warn('[restore] Could not remove temporary snapshot:', err);
    }
  }
}
