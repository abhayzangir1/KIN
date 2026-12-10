import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const dpapiPrefix = 'kin-dpapi:v1:';
const maxFileBytes = 128 * 1024;

function windowsPowerShell(script: string, input: unknown): string {
  const windows = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const source = `
    [Console]::Error.WriteLine('KIN_DPAPI_STAGE=input')
    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
    ${script}
  `;
  return execFileSync(
    path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {
      input: `${Buffer.from(JSON.stringify(input), 'utf8').toString('base64')}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true, timeout: 10_000, maxBuffer: maxFileBytes * 2,
    }
  ).trim();
}

function dpapi(operation: 'Protect' | 'Unprotect', data: string): string {
  try {
    const output = windowsPowerShell(`
      $ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      try {
        [Console]::Error.WriteLine('KIN_DPAPI_STAGE=assembly')
        Add-Type -AssemblyName System.Security
        $payload = [Convert]::FromBase64String(($json | ConvertFrom-Json).data)
        $purpose = [Text.Encoding]::UTF8.GetBytes('KIN/vault-key/v1')
        $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
        [Console]::Error.WriteLine('KIN_DPAPI_STAGE=protection')
        $result = [Security.Cryptography.ProtectedData]::${operation}($payload, $purpose, $scope)
        [Console]::Error.WriteLine('KIN_DPAPI_STAGE=output')
        [Console]::Write([Convert]::ToBase64String($result))
      } catch {
        [Console]::Error.WriteLine(('KIN_DPAPI_HRESULT={0:X8}' -f $_.Exception.GetBaseException().HResult))
        exit 1
      }
    `, { data });
    if (!output || Buffer.from(output, 'base64').toString('base64') !== output) throw new Error();
    return output;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string | Buffer };
    // Extract only allowlisted markers. Raw process output may contain key material.
    const stderr = failure.stderr?.toString() ?? '';
    const hresult = /^KIN_DPAPI_HRESULT=([0-9A-F]{8})\s*$/m.exec(stderr)?.[1];
    const phase = Array.from(stderr.matchAll(/^KIN_DPAPI_STAGE=(input|assembly|protection|output)\s*$/gm)).at(-1)?.[1];
    const diagnostic = hresult ? ` DPAPI status: 0x${hresult}.`
      : /^(ETIMEDOUT|ENOENT|EACCES)$/.test(failure.code ?? '')
        ? ` PowerShell process error: ${failure.code}.${phase ? ` Last helper phase: ${phase}.` : ''}`
        : '';
    const message = operation === 'Unprotect'
      ? 'Windows could not unlock the vault key. Start KIN with the Windows account that protected it.'
      : 'Windows could not protect the vault key. The existing key file was preserved.';
    throw new Error(message + diagnostic);
  }
}

export function encodeVaultKey(material: string): string {
  return process.platform === 'win32'
    ? dpapiPrefix + dpapi('Protect', Buffer.from(material, 'utf8').toString('base64'))
    : material;
}

export function decodeVaultKey(record: Buffer): { material: string; needsProtection: boolean } {
  const text = record.toString('utf8').trim();
  const protectedRecord = text.startsWith(dpapiPrefix);
  if (text.startsWith('kin-dpapi:') && (!protectedRecord || process.platform !== 'win32')) {
    throw new Error('This vault key requires a supported Windows data protection provider.');
  }
  const material = protectedRecord
    ? Buffer.from(dpapi('Unprotect', text.slice(dpapiPrefix.length)), 'base64').toString('utf8').trim()
    : text;
  if (!material) throw new Error('Vault key file is empty.');
  return { material, needsProtection: process.platform === 'win32' && !protectedRecord };
}

export function readVaultKeyFile(file: string): Buffer | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('Vault key must be a private regular file.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino) {
      throw new Error('Vault key file changed while it was being opened.');
    }
    if (process.getuid && stat.uid !== process.getuid()) throw new Error('Vault key has a different owner.');
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    const data = Buffer.alloc(maxFileBytes + 1);
    let offset = 0;
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset > maxFileBytes) throw new Error('Vault key file exceeds the size limit.');
    return data.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** Publishes a key over the expected record, or only if the destination is absent. */
export function publishVaultKeyFile(file: string, record: string, expected?: Buffer): boolean {
  if (Buffer.byteLength(record) > maxFileBytes) throw new Error('Protected vault key exceeds the size limit.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  file = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  const temporaryFd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(temporaryFd, record);
      fs.fsyncSync(temporaryFd);
    } finally {
      fs.closeSync(temporaryFd);
    }
    if (process.platform === 'win32') {
      const identity = createHash('sha256').update(path.resolve(file).toLowerCase()).digest('hex');
      const result = windowsPowerShell(`
        $ErrorActionPreference = 'Stop'
        $request = $json | ConvertFrom-Json
        $mutex = [Threading.Mutex]::new($false, 'Global\\KIN-vault-key-' + $request.identity)
        $held = $false
        try {
          try { $held = $mutex.WaitOne(4000) } catch [Threading.AbandonedMutexException] { $held = $true }
          if (-not $held) { throw 'Vault key update timed out.' }
          $entry = Get-Item -LiteralPath $request.file -Force -ErrorAction SilentlyContinue
          if ($null -ne $entry -and ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw 'Vault key destination is not a regular file.'
          }
          if ($null -eq $request.expected) {
            if ($null -ne $entry) { [Console]::Write('changed'); return }
            [IO.File]::Move($request.temporary, $request.file)
          } else {
            if ($null -eq $entry -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($request.file)) -cne $request.expected) {
              [Console]::Write('changed'); return
            }
            [IO.File]::Replace($request.temporary, $request.file, [NullString]::Value)
          }
          [Console]::Write('saved')
        } finally {
          if ($held) { $mutex.ReleaseMutex() }
          $mutex.Dispose()
        }
      `, { identity, file: path.resolve(file), temporary: path.resolve(temporary), expected: expected?.toString('base64') ?? null });
      if (result === 'saved') return true;
      if (result === 'changed') return false;
      throw new Error();
    }
    if (expected) {
      if (!readVaultKeyFile(file)?.equals(expected)) return false;
      fs.renameSync(temporary, file);
    } else {
      fs.linkSync(temporary, file); // Atomically publish without clobbering another daemon's key.
    }
    return true;
  } catch (err) {
    if (!expected && (err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw new Error('Could not safely persist the vault key file.');
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
