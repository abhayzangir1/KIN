import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function loadIpcToken(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, 'ipc_auth.token');
  if (!fs.lstatSync(tokenPath, { throwIfNoEntry: false })) {
    const token = randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(tokenPath, token, { flag: 'wx', mode: 0o600 });
      return token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  const entry = fs.lstatSync(tokenPath);
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('IPC token must be a private regular file.');
  const fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1) {
      throw new Error('IPC token file changed while opening it.');
    }
    if (process.getuid && stat.uid !== process.getuid()) throw new Error('IPC token has a different owner.');
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    if (stat.size < 64 || stat.size > 66) throw new Error('IPC token file is invalid.');
    const bytes = Buffer.alloc(67);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (size > 66) throw new Error('IPC token file is invalid.');
    const existing = bytes.toString('utf8', 0, size).trim();
    if (!/^[0-9a-f]{64}$/.test(existing)) throw new Error('IPC token file is invalid.');
    return existing;
  } finally {
    fs.closeSync(fd);
  }
}
