import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';

/** Terminates a child launched by KIN with its own process group on Unix. */
export async function terminateOwnedProcessTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>(resolve => {
      execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
        if (error && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    proc.kill('SIGKILL');
  }
}
