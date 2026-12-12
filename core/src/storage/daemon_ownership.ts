import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const lockSuffix = '.kin-lock.sqlite';
const SQLITE_BUSY = 5;

function acquireLock(lockPath: string, resource: string): DatabaseSync {
  try {
    fs.closeSync(fs.openSync(lockPath, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(lockPath);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`KIN cannot use the lock file for ${resource}: ${lockPath}`);
  }

  // A separate SQLite file lets the daemon hold an OS-backed lock without
  // interfering with transactions or staged restores of its main database.
  const lock = new DatabaseSync(lockPath, { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) {
      throw new Error(`Another KIN daemon is using ${resource}. Stop it before starting KIN.`, { cause: error });
    }
    throw error;
  }
}

export function acquireDaemonOwnership(dataDir: string, dbPath: string): string {
  const locks = [acquireLock(path.join(fs.realpathSync(dataDir), `kin-profile${lockSuffix}`), 'this profile')];
  try {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const canonicalParent = fs.realpathSync(path.dirname(dbPath));
      const candidate = path.join(canonicalParent, path.basename(dbPath));
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      dbPath = stat ? fs.realpathSync(candidate) : candidate;
      const target = stat && fs.statSync(dbPath);
      if (dbPath.toLowerCase().endsWith(lockSuffix) ||
          (target && (!target.isFile() || target.nlink !== 1))) {
        throw new Error(`KIN requires a regular database file with a single filesystem link: ${dbPath}`);
      }
      locks.push(acquireLock(`${dbPath}${lockSuffix}`, 'this database'));
    }
  } catch (error) {
    for (const lock of locks) lock.close();
    throw error;
  }

  // Keep both locks until process exit. The OS also releases them on a crash.
  // Leave the lock files in place so contenders always lock the same inode.
  process.once('exit', () => {
    for (const lock of locks) lock.close();
  });
  return dbPath;
}
