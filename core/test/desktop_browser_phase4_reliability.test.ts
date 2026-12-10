import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DesktopCaptureError, DesktopController } from '../src/computer/desktop_controller.js';
import { ComputerSupervisor } from '../src/computer/computer_supervisor.js';
import { BrowserController } from '../src/browser/browser_controller.js';
import { closeOwnedBrowser } from '../src/browser/close_browser.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

describe('Phase 4 Desktop & Browser Automation Reliability', () => {
  let desktopController: DesktopController;
  let supervisor: ComputerSupervisor;
  let testProfileDir: string;

  beforeEach(() => {
    testProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-phase4-'));
    desktopController = new DesktopController();
    supervisor = new ComputerSupervisor({
      baseProfileDir: testProfileDir,
      idleThresholdMs: 5000,
    });
  });

  afterEach(async () => {
    try {
      await supervisor.shutdown();
      fs.rmSync(testProfileDir, { recursive: true, force: true });
    } catch {}
  });

  it('terminates the owned browser process if graceful shutdown stalls', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
    });
    try {
      await once(child, 'spawn');
      const close = vi.fn(() => new Promise<void>(() => {}));
      await closeOwnedBrowser({ process: () => child, close }, 50);
      expect(close).toHaveBeenCalledTimes(1);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 15_000);

  describe('DesktopController Coordinate Hardening & Boundaries', () => {
    it('rejects non-finite, NaN, and invalid coordinate types gracefully', async () => {
      const resNaN = await desktopController.mouseMove(NaN, 100);
      expect(resNaN.success).toBe(false);
      expect(resNaN.error).toContain('Invalid coordinates');

      const resInf = await desktopController.mouseClick(100, Infinity);
      expect(resInf.success).toBe(false);
      expect(resInf.error).toContain('Invalid coordinates');

      const resString = await desktopController.mouseMove('50' as any, 100);
      expect(resString.success).toBe(false);
      expect(resString.error).toContain('Invalid coordinates');
    });

    it('clamps coordinates safely to prevent Win32 integer conversion overflow', async () => {
      // Even if extreme coordinates are passed, it should safely clamp rather than throw syntax exceptions
      const res = await desktopController.mouseMove(999999, 999999);
      if (process.platform === 'win32') {
        expect(res.success).toBe(true);
      } else {
        expect(res.success).toBe(false);
      }
    });

    it('excludes dangerous system interpreters from discovered apps', async () => {
      const apps = await desktopController.discoverInstalledApps();
      expect(Array.isArray(apps)).toBe(true);

      const blockedNames = ['cmd', 'powershell', 'pwsh', 'bash', 'regedit', 'certutil'];
      for (const app of apps) {
        const base = path.basename(app.executablePath, path.extname(app.executablePath)).toLowerCase();
        expect(blockedNames.includes(base)).toBe(false);
      }
    });

    it('returns a captured frame and rejects failed or synthetic output', async () => {
      Object.assign(desktopController, { isWindows: true });
      const native = vi.spyOn(desktopController, 'runPowerShell');
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAA=';
      native.mockResolvedValueOnce({ stdout: `META_INTERACTIVE:1x1|4|\n${png}`, stderr: '', exitCode: 0 });
      await expect(desktopController.captureScreen()).resolves.toMatchObject({
        width: 1, height: 1, sessionId: 4, base64: png, mimeType: 'image/png', interactive: true,
      });
      native.mockResolvedValueOnce({ stdout: `META_HEADLESS:1x1|4|\n${png}`, stderr: '', exitCode: 0 });
      await expect(desktopController.captureScreen()).rejects.toThrow(DesktopCaptureError);
      native.mockResolvedValueOnce({ stdout: `META_INTERACTIVE:1920x1080|4|\n${png}`, stderr: '', exitCode: 0 });
      await expect(desktopController.captureScreen()).rejects.toThrow('invalid image');
      native.mockResolvedValueOnce({ stdout: '', stderr: 'No display', exitCode: 1 });
      await expect(desktopController.captureScreen()).rejects.toThrow('interactive Windows session');
      const cancellation = new AbortController();
      cancellation.abort();
      await expect(desktopController.captureScreen({}, cancellation.signal)).rejects.toThrow('cancelled');
      expect(native).toHaveBeenCalledTimes(4);

      Object.assign(desktopController, { isWindows: false });
      await expect(desktopController.captureScreen()).rejects.toThrow('unavailable on this platform');
      expect(native).toHaveBeenCalledTimes(4);
    });

    it('reports display geometry from enumeration and does not invent a display on failure', async () => {
      Object.assign(desktopController, { isWindows: true });
      const native = vi.spyOn(desktopController, 'runPowerShell');
      native.mockResolvedValueOnce({ stdout: JSON.stringify({
        DeviceName: 'Fixture display', Width: 2560, Height: 1440, Primary: true, ScaleFactor: 1.25,
      }), stderr: '', exitCode: 0 });
      await expect(desktopController.getDisplays()).resolves.toEqual([
        { id: 'Fixture display', width: 2560, height: 1440, isPrimary: true, scaleFactor: 1.25 },
      ]);
      native.mockResolvedValueOnce({ stdout: '', stderr: 'No display', exitCode: 1 });
      await expect(desktopController.getDisplays()).resolves.toEqual([]);
    });
  });

  describe('ComputerSupervisor DesktopLock Mutex & Deadlock Reclamation', () => {
    it('manages mutual exclusion for interactive Win32 desktop control', async () => {
      const acquired1 = await supervisor.acquireDesktopLock('agent-orchestrator', 5000);
      expect(acquired1).toBe(true);
      expect(supervisor.isDesktopLocked()).toBe(true);
      expect(supervisor.getDesktopLockOwner()).toBe('agent-orchestrator');

      // Re-acquiring with same agent should succeed immediately (re-entrant)
      const reentrant = await supervisor.acquireDesktopLock('agent-orchestrator', 1000);
      expect(reentrant).toBe(true);

      supervisor.releaseDesktopLock('agent-orchestrator');
      expect(supervisor.isDesktopLocked()).toBe(false);
      expect(supervisor.getDesktopLockOwner()).toBeNull();
    });

    it('automatically reclaims stale DesktopLock held past timeout', async () => {
      // Agent 1 acquires lock
      await supervisor.acquireDesktopLock('agent-stalled', 5000);
      expect(supervisor.getDesktopLockOwner()).toBe('agent-stalled');

      // Simulate lock staleness by inspecting with small threshold (0ms)
      expect(supervisor.isDesktopLockStale(0)).toBe(true);

      const reclaimed = supervisor.reclaimStaleDesktopLock(0);
      expect(reclaimed).toBe(true);
      expect(supervisor.getDesktopLockOwner()).toBeNull();

      // Agent 2 can now acquire immediately
      const acquired2 = await supervisor.acquireDesktopLock('agent-active', 1000);
      expect(acquired2).toBe(true);
      expect(supervisor.getDesktopLockOwner()).toBe('agent-active');
      supervisor.releaseDesktopLock('agent-active');
    });

    it('adapts concurrency governor limits based on free memory tiers', async () => {
      // Simulate low memory (< 2.5 GB)
      const lowSupervisor = new ComputerSupervisor({
        baseProfileDir: testProfileDir,
        freeMemProvider: () => 1.5 * 1024 * 1024 * 1024,
      });
      let status = lowSupervisor.getGovernorStatus();
      expect(status.tier).toBe('low');
      expect(status.maxBrowserContexts).toBe(1);
      expect(status.maxShellProcesses).toBe(1);
      await lowSupervisor.shutdown();

      // Simulate high memory (> 6.0 GB)
      const highSupervisor = new ComputerSupervisor({
        baseProfileDir: testProfileDir,
        freeMemProvider: () => 8.0 * 1024 * 1024 * 1024,
      });
      status = highSupervisor.getGovernorStatus();
      expect(status.tier).toBe('high');
      expect(status.maxBrowserContexts).toBe(3);
      expect(status.maxShellProcesses).toBe(4);
      await highSupervisor.shutdown();
    });
  });

  describe('BrowserController Process Lifecycle & Zombie Guard', () => {
    it('closes browser cleanly without leaking references', async () => {
      const browserCtrl = new BrowserController();
      expect(browserCtrl.getStatus().active).toBe(false);

      // Closing unlaunched controller should safely no-op
      await expect(browserCtrl.close()).resolves.not.toThrow();
    });
  });
});
