import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadIpcToken } from '../src/security/ipc_token.js';

describe('Profile IPC token storage', () => {
  let temp: string;

  beforeEach(() => { temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-ipc-profile-')); });
  afterEach(() => { fs.rmSync(temp, { recursive: true, force: true }); });

  it('creates a stable token per profile without inheriting a legacy copy', () => {
    const first = path.join(temp, 'first');
    const second = path.join(temp, 'second');
    const legacyPath = path.join(first, '.kin', 'ipc_auth.token');
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, 'c'.repeat(64));

    const canonical = loadIpcToken(first);
    expect(canonical).toMatch(/^[a-f0-9]{64}$/);
    expect(canonical).not.toBe(fs.readFileSync(legacyPath, 'utf8'));
    expect(loadIpcToken(first)).toBe(canonical);
    expect(loadIpcToken(second)).not.toBe(canonical);
    expect(fs.existsSync(path.join(second, '.kin'))).toBe(false);
  });

  it('refuses a corrupt token without replacing its contents', () => {
    const tokenPath = path.join(temp, 'ipc_auth.token');
    fs.writeFileSync(tokenPath, 'corrupt');
    expect(() => loadIpcToken(temp)).toThrow('IPC token file is invalid');
    expect(fs.readFileSync(tokenPath, 'utf8')).toBe('corrupt');
  });

  it('uses owner-only permissions on POSIX and rejects a directory on all platforms', () => {
    const tokenPath = path.join(temp, 'ipc_auth.token');
    const expected = loadIpcToken(temp);
    if (process.platform !== 'win32') {
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
      fs.chmodSync(tokenPath, 0o644);
      expect(loadIpcToken(temp)).toBe(expected);
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    }
    fs.unlinkSync(tokenPath);
    fs.mkdirSync(tokenPath);
    expect(() => loadIpcToken(temp)).toThrow('private regular file');
  });
});
