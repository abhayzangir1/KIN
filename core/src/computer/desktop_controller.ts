// ============================================================================
// KIN DESKTOP & LOCAL COMPUTER USE CONTROLLER
// Coherent display inspection, screen capture, mouse/keyboard interaction,
// application discovery, launch, and window lifecycle management.
// ============================================================================

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DisplayInfo {
  id: string;
  width: number;
  height: number;
  isPrimary: boolean;
  scaleFactor: number;
}

export interface DiscoveredApp {
  id: string;
  name: string;
  executablePath: string;
  category: 'development' | 'browser' | 'communication' | 'productivity' | 'system' | 'other';
  source?: string;
  icon?: string;
  version?: string;
}

export interface WindowInfo {
  handle: string;
  title: string;
  processName: string;
  pid: number;
  isForeground: boolean;
}

export interface CaptureResult {
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  timestamp: number;
  isHeadless?: boolean;
  sessionId?: number;
  interactive?: boolean;
  notice?: string;
}

export interface InteractionResult {
  success: boolean;
  action: string;
  details?: Record<string, any>;
  error?: string;
  activated?: boolean;
  focusLocked?: boolean;
  notice?: string;
}

export class DesktopController {
  private isWindows: boolean = process.platform === 'win32';
  private cachedWindows: { data: WindowInfo[]; timestamp: number } | null = null;
  private pendingListPromise: Promise<WindowInfo[]> | null = null;

  /**
   * Discovers installed desktop applications across common directories,
   * registry keys, and known developer tools.
   */
  public async discoverInstalledApps(): Promise<DiscoveredApp[]> {
    const apps: DiscoveredApp[] = [];
    const seenPaths = new Set<string>();
    const blockedExes = new Set([
      'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'wscript', 'cscript', 'mshta',
      'reg', 'regedit', 'certutil', 'bitsadmin', 'rundll32'
    ]);

    const addApp = (name: string, exePath: string, category: DiscoveredApp['category'], version?: string) => {
      const normalized = path.normalize(exePath).toLowerCase();
      if (seenPaths.has(normalized)) return;
      const baseExe = path.basename(exePath, path.extname(exePath)).toLowerCase();
      if (blockedExes.has(baseExe) || blockedExes.has(name.toLowerCase())) return;
      if (fs.existsSync(exePath)) {
        seenPaths.add(normalized);
        const id = `app-${name.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()}`;
        apps.push({ id, name, executablePath: exePath, category, source: category, version });
      }
    };

    if (this.isWindows) {
      const progFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
      const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const localAppData = process.env['LOCALAPPDATA'] || 'C:\\Users\\Default\\AppData\\Local';
      const appData = process.env['APPDATA'] || 'C:\\Users\\Default\\AppData\\Roaming';
      const windir = process.env['WINDIR'] || 'C:\\Windows';

      // 1. Browsers
      addApp('Google Chrome', path.join(progFiles, 'Google\\Chrome\\Application\\chrome.exe'), 'browser');
      addApp('Google Chrome', path.join(progFilesX86, 'Google\\Chrome\\Application\\chrome.exe'), 'browser');
      addApp('Google Chrome', path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe'), 'browser');
      addApp('Microsoft Edge', path.join(progFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe'), 'browser');
      addApp('Microsoft Edge', path.join(progFiles, 'Microsoft\\Edge\\Application\\msedge.exe'), 'browser');
      addApp('Brave Browser', path.join(progFiles, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'), 'browser');
      addApp('Mozilla Firefox', path.join(progFiles, 'Mozilla Firefox\\firefox.exe'), 'browser');

      // 2. Development Tools
      addApp('Visual Studio Code', path.join(localAppData, 'Programs\\Microsoft VS Code\\Code.exe'), 'development');
      addApp('Visual Studio Code', path.join(progFiles, 'Microsoft VS Code\\Code.exe'), 'development');
      addApp('Android Studio', path.join(progFiles, 'Android\\Android Studio\\bin\\studio64.exe'), 'development');
      addApp('Git Bash', path.join(progFiles, 'Git\\git-bash.exe'), 'development');
      addApp('Windows Terminal', path.join(localAppData, 'Microsoft\\WindowsApps\\wt.exe'), 'development');
      addApp('Postman', path.join(localAppData, 'Postman\\app\\Postman.exe'), 'development');

      // 3. Communication
      addApp('WhatsApp', path.join(localAppData, 'WhatsApp\\WhatsApp.exe'), 'communication');
      addApp('Slack', path.join(localAppData, 'slack\\slack.exe'), 'communication');
      addApp('Discord', path.join(localAppData, 'Discord\\Update.exe'), 'communication');
      addApp('Telegram', path.join(appData, 'Telegram Desktop\\Telegram.exe'), 'communication');

      // 4. Productivity & System
      addApp('Notepad', path.join(windir, 'notepad.exe'), 'productivity');
      addApp('Calculator', path.join(windir, 'system32\\calc.exe'), 'productivity');
      addApp('PowerShell', path.join(windir, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), 'system');
      addApp('Command Prompt', path.join(windir, 'System32\\cmd.exe'), 'system');
      addApp('Explorer', path.join(windir, 'explorer.exe'), 'system');

      // 5. Query Registry App Paths via PowerShell
      try {
        const psCmd = `Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*' | Select-Object -Property '(default)' | ConvertTo-Json`;
        const res = await this.runPowerShell(psCmd);
        if (res.stdout) {
          const parsed = JSON.parse(res.stdout);
          const entries = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of entries) {
            const rawPath = item['(default)'];
            if (rawPath && typeof rawPath === 'string' && rawPath.endsWith('.exe')) {
              const cleaned = rawPath.replace(/^"|"$/g, '');
              const base = path.basename(cleaned, '.exe');
              addApp(base, cleaned, 'other');
            }
          }
        }
      } catch (err) { console.debug("[desktop_controller] Suppressed exception in catch block:", err); }
    } else {
      // macOS fallbacks
      addApp('Terminal', '/System/Applications/Utilities/Terminal.app', 'system');
      addApp('VS Code', '/Applications/Visual Studio Code.app', 'development');
      addApp('Google Chrome', '/Applications/Google Chrome.app', 'browser');

      if (process.platform === 'linux') {
        addApp('curl', '/usr/bin/curl', 'development');
        addApp('git', '/usr/bin/git', 'development');
        addApp('Google Chrome', '/usr/bin/google-chrome', 'browser');
        addApp('Chromium', '/usr/bin/chromium-browser', 'browser');
      }
    }

    return apps.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Launches a specified application by recognized name or absolute executable path.
   */
  public async launchApp(appNameOrPath: string, args: string[] = []): Promise<InteractionResult> {
    try {
      const baseExe = path.basename(appNameOrPath, path.extname(appNameOrPath)).toLowerCase();
      const blockedExes = new Set([
        'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'wscript', 'cscript', 'mshta',
        'reg', 'regedit', 'certutil', 'bitsadmin', 'rundll32'
      ]);
      if (blockedExes.has(baseExe)) {
        return {
          success: false,
          action: 'launchApp',
          error: `Direct spawning of system command interpreter '${baseExe}' is prohibited via desktopLaunchApp.`,
        };
      }

      let targetPath = appNameOrPath;

      if (!fs.existsSync(appNameOrPath)) {
        // Attempt to find by registered app name
        const discovered = await this.discoverInstalledApps();
        const found = discovered.find(
          (a) =>
            a.name.toLowerCase() === appNameOrPath.toLowerCase() ||
            path.basename(a.executablePath, '.exe').toLowerCase() === appNameOrPath.toLowerCase()
        );
        if (found) {
          targetPath = found.executablePath;
        } else {
          return {
            success: false,
            action: 'launchApp',
            error: `Application '${appNameOrPath}' not found in discovered installed apps or filesystem path.`,
          };
        }
      }

      if (this.isWindows) {
        const child = childProcess.spawn(targetPath, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.on('error', () => {});
        child.unref();

        return {
          success: true,
          action: 'launchApp',
          details: {
            appName: path.basename(targetPath, path.extname(targetPath)),
            executablePath: targetPath,
            pid: child.pid,
          },
        };
      } else if (process.platform === 'darwin') {
        const child = childProcess.spawn('open', ['-a', targetPath, ...args], {
          detached: true,
          stdio: 'ignore',
        });
        child.on('error', () => {});
        child.unref();

        return {
          success: true,
          action: 'launchApp',
          details: {
            appName: path.basename(targetPath, path.extname(targetPath)),
            executablePath: targetPath,
            pid: child.pid,
          },
        };
      } else {
        // Linux / Unix: spawn targetPath directly, or use xdg-open for desktop entries / URLs
        let child: childProcess.ChildProcess;
        if (targetPath.endsWith('.desktop') || targetPath.startsWith('http://') || targetPath.startsWith('https://')) {
          child = childProcess.spawn('xdg-open', [targetPath, ...args], {
            detached: true,
            stdio: 'ignore',
          });
        } else {
          // If executable exists on disk, spawn directly; otherwise fallback to xdg-open
          const useDirect = fs.existsSync(targetPath);
          if (useDirect) {
            child = childProcess.spawn(targetPath, args, {
              detached: true,
              stdio: 'ignore',
            });
          } else {
            child = childProcess.spawn('xdg-open', [targetPath, ...args], {
              detached: true,
              stdio: 'ignore',
            });
          }
        }
        child.on('error', () => {});
        child.unref();

        return {
          success: true,
          action: 'launchApp',
          details: {
            appName: path.basename(targetPath, path.extname(targetPath)),
            executablePath: targetPath,
            pid: child.pid,
          },
        };
      }
    } catch (err: any) {
      return {
        success: false,
        action: 'launchApp',
        error: err.message,
      };
    }
  }

  /**
   * Returns active top-level GUI windows.
   */
  public async listWindows(forceRefresh = false): Promise<WindowInfo[]> {
    if (!this.isWindows) {
      return [];
    }

    if (!forceRefresh && this.cachedWindows && Date.now() - this.cachedWindows.timestamp < 10000) {
      return this.cachedWindows.data;
    }

    if (this.pendingListPromise) {
      return this.pendingListPromise;
    }

    try {
      this.pendingListPromise = new Promise<WindowInfo[]>((resolve) => {
        const psCmd = `powershell -NoProfile -NonInteractive -Command "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object @{Name='windowId';Expression={$_.Id.ToString()}}, @{Name='title';Expression={$_.MainWindowTitle}}, @{Name='app';Expression={$_.ProcessName}}, @{Name='pid';Expression={$_.Id}} | ConvertTo-Json -Compress"`;

        childProcess.exec(psCmd, { timeout: 5000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
          this.pendingListPromise = null;
          if (err || !stdout || !stdout.trim()) {
            return resolve(this.cachedWindows?.data || []);
          }

          try {
            const raw = JSON.parse(stdout.trim());
            const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
            const windows: WindowInfo[] = [];
            const seen = new Set<string>();

            for (const item of items) {
              const pid = Number(item.pid || item.windowId);
              const title = String(item.title || '').trim();
              const processName = String(item.app || '').replace(/\.exe$/i, '');
              if (!title || Number.isNaN(pid)) continue;

              const key = `${pid}-${title}`;
              if (seen.has(key)) continue;
              seen.add(key);

              windows.push({
                handle: String(item.windowId || pid),
                title,
                processName,
                pid,
                isForeground: false,
              });
            }

            this.cachedWindows = { data: windows, timestamp: Date.now() };
            resolve(windows);
          } catch (jsonErr) {
            console.debug('[DesktopController] listWindows JSON parse error:', jsonErr);
            resolve(this.cachedWindows?.data || []);
          }
        });
      });
      return await this.pendingListPromise;
    } catch (err: any) {
      console.warn('[DesktopController] listWindows error:', err.message);
      this.pendingListPromise = null;
      return this.cachedWindows?.data || [];
    }
  }

  /**
   * Focuses / brings a specific window to the foreground.
   */
  public async focusWindow(titleOrPid: string | number, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'focusWindow', error: 'Focus window only supported on Windows' };
    }

    try {
      const isNum = (typeof titleOrPid === 'number' && Number.isInteger(titleOrPid) && titleOrPid > 0) || (/^\d+$/.test(String(titleOrPid).trim()));
      const num = Number(titleOrPid);
      const b64 = Buffer.from(String(titleOrPid), 'utf-8').toString('base64');
      const filter = isNum
        ? `$targetTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); $p = Get-Process -Id ${num} -ErrorAction SilentlyContinue; if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowHandle -eq ${num} } | Select-Object -First 1 }; if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowTitle -like ('*' + $targetTitle + '*') } | Select-Object -First 1 }`
        : `$targetTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); $p = Get-Process | Where-Object { $_.MainWindowTitle -like ('*' + $targetTitle + '*') } | Select-Object -First 1`;

      const psScript = `
        ${filter}
        if (-not $p) { Write-Output "NOT_FOUND"; exit 0 }
        $sig = @'
[DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
[DllImport("kernel32.dll")]
public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")]
public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("user32.dll")]
public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")]
public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")]
public static extern bool BringWindowToTop(IntPtr hWnd);
[DllImport("user32.dll")]
public static extern bool FlashWindow(IntPtr hWnd, bool bInvert);
'@
        Add-Type -MemberDefinition $sig -Name "Win32Focus" -Namespace "Win32" -ErrorAction SilentlyContinue

        $fgHWnd = [Win32.Win32Focus]::GetForegroundWindow()
        $fgThread = 0
        if ($fgHWnd -ne [IntPtr]::Zero) {
          $nullPid = 0
          $fgThread = [Win32.Win32Focus]::GetWindowThreadProcessId($fgHWnd, [ref]$nullPid)
        }
        $curThread = [Win32.Win32Focus]::GetCurrentThreadId()

        $attached = $false
        if ($fgThread -ne 0 -and $curThread -ne $fgThread) {
          try {
            $attached = [Win32.Win32Focus]::AttachThreadInput($curThread, $fgThread, $true)
          } catch {
            Write-Verbose "AttachThreadInput attach failed: $($_.Exception.Message)"
          }
        }

        try {
          $ws = New-Object -ComObject WScript.Shell
          $ws.SendKeys('%')
        } catch {
          Write-Verbose "WScript.Shell SendKeys failed: $($_.Exception.Message)"
        }

        [Win32.Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
        [Win32.Win32Focus]::BringWindowToTop($p.MainWindowHandle) | Out-Null
        $res = [Win32.Win32Focus]::SetForegroundWindow($p.MainWindowHandle)

        if ($attached) {
          try {
            [Win32.Win32Focus]::AttachThreadInput($curThread, $fgThread, $false) | Out-Null
          } catch {
            Write-Verbose "AttachThreadInput detach failed: $($_.Exception.Message)"
          }
        }

        if (-not $res) {
          [Win32.Win32Focus]::FlashWindow($p.MainWindowHandle, $true) | Out-Null
          Write-Output ("FOCUS_LOCKED:" + $p.MainWindowTitle + "|" + $p.MainWindowHandle)
        } else {
          Write-Output ("ACTIVATED:" + $p.MainWindowTitle + "|" + $p.MainWindowHandle)
        }
      `;

      const res = await this.runPowerShell(psScript, abortSignal);
      if (res.exitCode !== 0 || res.stdout.includes('NOT_FOUND')) {
        return { success: false, action: 'focusWindow', error: `Window '${titleOrPid}' not found` };
      }

      const out = res.stdout.trim();
      const isLocked = out.includes('FOCUS_LOCKED:');
      const isActivated = out.includes('ACTIVATED:') || out.includes('SUCCESS:');

      return {
        success: true,
        action: 'focusWindow',
        activated: isActivated,
        focusLocked: isLocked,
        notice: isLocked
          ? 'Window restored and taskbar alert flashed. Windows background focus lock (LockSetForegroundWindow) prevented background focus stealing without operator interaction.'
          : 'Window activated and brought to foreground.',
        details: { target: titleOrPid, output: out, focusLocked: isLocked, activated: isActivated },
      };
    } catch (err: any) {
      return { success: false, action: 'focusWindow', error: err.message };
    }
  }

  /**
   * Closes a window gracefully by title or PID.
   */
  public async closeWindow(titleOrPid: string | number, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'closeWindow', error: 'Close window only supported on Windows' };
    }

    try {
      const isNum = (typeof titleOrPid === 'number' && Number.isInteger(titleOrPid) && titleOrPid > 0) || (/^\d+$/.test(String(titleOrPid).trim()));
      const num = Number(titleOrPid);
      const b64 = Buffer.from(String(titleOrPid), 'utf-8').toString('base64');
      const filter = isNum
        ? `$targetTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); $p = Get-Process -Id ${num} -ErrorAction SilentlyContinue; if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowHandle -eq ${num} } | Select-Object -First 1 }; if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowTitle -like ('*' + $targetTitle + '*') } | Select-Object -First 1 }`
        : `$targetTitle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); $p = Get-Process | Where-Object { $_.MainWindowTitle -like ('*' + $targetTitle + '*') } | Select-Object -First 1`;

      const psScript = `
        ${filter}
        if (-not $p) { Write-Output "NOT_FOUND"; exit 0 }
        $closed = $p.CloseMainWindow()
        if (-not $closed) { Stop-Process -Id $p.Id -Force }
        Write-Output "CLOSED"
      `;

      const res = await this.runPowerShell(psScript, abortSignal);
      if (res.exitCode !== 0 || res.stdout.includes('NOT_FOUND')) {
        return { success: false, action: 'closeWindow', error: `Window '${titleOrPid}' not found` };
      }

      return { success: true, action: 'closeWindow', details: { target: titleOrPid } };
    } catch (err: any) {
      return { success: false, action: 'closeWindow', error: err.message };
    }
  }

  /**
   * Retrieves display geometry & resolution.
   */
  public async getDisplays(): Promise<DisplayInfo[]> {
    if (!this.isWindows) {
      return [{ id: 'disp-0', width: 1920, height: 1080, isPrimary: true, scaleFactor: 1.0 }];
    }

    try {
      const psScript = `
        Add-Type -AssemblyName System.Windows.Forms,System.Drawing
        Add-Type @"
          using System;
          using System.Runtime.InteropServices;
          public class KinDisplayDpi {
            [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
            [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
            [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
            [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
            public static double GetScaleForPoint(int x, int y) {
              try {
                POINT pt = new POINT { X = x + 1, Y = y + 1 };
                IntPtr hMon = MonitorFromPoint(pt, 2);
                if (hMon != IntPtr.Zero) {
                  uint dx, dy;
                  if (GetDpiForMonitor(hMon, 0, out dx, out dy) == 0 && dx > 0) {
                    return Math.Round((double)dx / 96.0, 4);
                  }
                }
              } catch {}
              return 1.0;
            }
          }
"@
        try { [KinDisplayDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch {}
        $screens = [System.Windows.Forms.Screen]::AllScreens
        if ($screens -and $screens.Count -gt 0) {
          $screens | ForEach-Object {
            $scale = [KinDisplayDpi]::GetScaleForPoint($_.Bounds.X, $_.Bounds.Y)
            if ($scale -le 0) { $scale = 1.0 }
            [PSCustomObject]@{
              DeviceName = $_.DeviceName
              Width = $_.Bounds.Width
              Height = $_.Bounds.Height
              Primary = $_.Primary
              ScaleFactor = $scale
            }
          } | ConvertTo-Json
        } else {
          Write-Output '[{"DeviceName":"\\\\\\\\.\\\\HEADLESS_DISPLAY0","Width":1920,"Height":1080,"Primary":true,"ScaleFactor":1.0}]'
        }
      `;
      const res = await this.runPowerShell(psScript);
      if (!res.stdout || !res.stdout.trim()) {
        return [{ id: 'disp-0', width: 1920, height: 1080, isPrimary: true, scaleFactor: 1.0 }];
      }

      const parsed = JSON.parse(res.stdout);
      const items = Array.isArray(parsed) ? parsed : [parsed];

      return items.map((screen: any, idx: number) => ({
        id: `disp-${idx}`,
        width: Number(screen.Width || 1920),
        height: Number(screen.Height || 1080),
        isPrimary: Boolean(screen.Primary),
        scaleFactor: Number.isFinite(Number(screen.ScaleFactor)) && Number(screen.ScaleFactor) > 0 ? Number(screen.ScaleFactor) : 1.0,
      }));
    } catch (err) {
      console.debug('[DesktopController] getDisplays resolution notice:', err);
      return [{ id: 'disp-0', width: 1920, height: 1080, isPrimary: true, scaleFactor: 1.0 }];
    }
  }

  /**
   * Captures screen contents using Windows Forms / GDI+ Graphics.
   * Gracefully detects headless vs interactive desktop sessions.
   */
  public async captureScreen(options: { fullScreen?: boolean; format?: 'png' | 'jpeg' } = {}): Promise<CaptureResult> {
    const format = options.format || 'png';
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const now = Date.now();

    if (!this.isWindows) {
      // Return 1x1 transparent placeholder when in non-Windows test environment
      return {
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAA=',
        mimeType: 'image/png',
        width: 1920,
        height: 1080,
        timestamp: now,
        isHeadless: true,
        interactive: false,
        notice: 'Non-Windows test environment placeholder.',
      };
    }

    try {
      const psScript = `
        Add-Type -AssemblyName System.Windows.Forms,System.Drawing
        $sessionId = (Get-Process -Id $PID).SessionId
        $isInteractive = [System.Environment]::UserInteractive
        $primaryScreen = [System.Windows.Forms.Screen]::PrimaryScreen

        $canGdiCapture = $isInteractive -and ($primaryScreen -ne $null) -and ($primaryScreen.Bounds.Width -gt 0)

        if ($canGdiCapture) {
          try {
            $bounds = ${options.fullScreen ? '[System.Windows.Forms.SystemInformation]::VirtualScreen' : '$primaryScreen.Bounds'}
            $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
            $ms = New-Object System.IO.MemoryStream
            $fmt = [System.Drawing.Imaging.ImageFormat]::${format === 'jpeg' ? 'Jpeg' : 'Png'}
            $bmp.Save($ms, $fmt)
            $b64 = [Convert]::ToBase64String($ms.ToArray())
            $bmp.Dispose()
            $g.Dispose()
            $ms.Dispose()
            Write-Output ("META_INTERACTIVE:" + $bounds.Width + "x" + $bounds.Height + "|" + $sessionId + "|")
            Write-Output $b64
            exit 0
          } catch {
            # GDI CopyFromScreen failed in non-desktop context; fall through to headless virtual canvas
          }
        }

        # Headless / Virtual Display Fallback Canvas
        $w = 1920
        $h = 1080
        $bmp = New-Object System.Drawing.Bitmap $w, $h
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $brushBg = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(11, 16, 30))
        $g.FillRectangle($brushBg, 0, 0, $w, $h)

        $penGrid = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(25, 35, 60)), 1
        for ($x = 0; $x -lt $w; $x += 80) { $g.DrawLine($penGrid, $x, 0, $x, $h) }
        for ($y = 0; $y -lt $h; $y += 80) { $g.DrawLine($penGrid, 0, $y, $w, $y) }

        $fontTitle = New-Object System.Drawing.Font ("Consolas", 22, [System.Drawing.FontStyle]::Bold)
        $fontSub = New-Object System.Drawing.Font ("Consolas", 13, [System.Drawing.FontStyle]::Regular)
        $brushText = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(147, 197, 253))
        $brushSub = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(148, 163, 184))

        $timeStr = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss UTC")
        $g.DrawString("KIN - HEADLESS VIRTUAL DISPLAY SESSION", $fontTitle, $brushText, 80, 80)
        $g.DrawString("Session ID: $sessionId | Interactive: $isInteractive | Virtual Resolution: 1920x1080", $fontSub, $brushSub, 80, 130)
        $g.DrawString("Timestamp: $timeStr", $fontSub, $brushSub, 80, 160)
        $g.DrawString("Physical Display: Unattached / Background Session (GDI+ Direct Surface Unavailable)", $fontSub, $brushSub, 80, 190)

        $ms = New-Object System.IO.MemoryStream
        $fmt = [System.Drawing.Imaging.ImageFormat]::${format === 'jpeg' ? 'Jpeg' : 'Png'}
        $bmp.Save($ms, $fmt)
        $b64 = [Convert]::ToBase64String($ms.ToArray())
        $bmp.Dispose()
        $g.Dispose()
        $ms.Dispose()
        Write-Output ("META_HEADLESS:" + $w + "x" + $h + "|" + $sessionId + "|")
        Write-Output $b64
      `;

      // Use 32MB buffer capacity so 4K and multi-monitor PNG captures are never truncated
      const res = await this.runPowerShell(psScript, undefined, { maxBufferBytes: 32 * 1024 * 1024, timeoutMs: 30000 });
      const out = res.stdout;
      const metaMatch = out.match(/META_(INTERACTIVE|HEADLESS):(\d+)x(\d+)\|(\d*)\|([\s\S]*)/) || out.match(/META:(\d+)x(\d+)\|([\s\S]*)/);

      if (metaMatch) {
        const isHeadless = metaMatch[1] === 'HEADLESS';
        const width = parseInt(metaMatch[2] || metaMatch[1], 10);
        const height = parseInt(metaMatch[3] || metaMatch[2], 10);
        const sessionId = metaMatch[4] ? parseInt(metaMatch[4], 10) : undefined;
        const b64 = (metaMatch[5] || metaMatch[3] || '').trim().replace(/\r?\n/g, '');

        return {
          base64: b64,
          mimeType,
          width,
          height,
          timestamp: now,
          isHeadless,
          sessionId,
          interactive: !isHeadless,
          notice: isHeadless
            ? `Headless or non-interactive session detected (Session ID: ${sessionId ?? 'N/A'}). Virtual display frame generated.`
            : 'Interactive desktop surface captured via GDI+ Graphics.',
        };
      }

      throw new Error('Screen capture output parsing failed: ' + out.slice(0, 100));
    } catch (err: any) {
      console.warn('[DesktopController] captureScreen failed, returning fallback:', err.message);
      return {
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAA=',
        mimeType: 'image/png',
        width: 1920,
        height: 1080,
        timestamp: now,
        isHeadless: true,
        interactive: false,
        notice: `Screen capture fallback: ${err.message}`,
      };
    }
  }

  /**
   * Moves the cursor to (x, y) coordinates.
   */
  public async mouseMove(x: number, y: number, options?: { smooth?: boolean; steps?: number; abortSignal?: AbortSignal }): Promise<InteractionResult> {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { success: false, action: 'mouseMove', error: `Invalid coordinates: (${x}, ${y}). Coordinates must be finite numbers.` };
    }

    if (!this.isWindows) {
      return { success: false, action: 'mouseMove', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }

    const clampedX = Math.max(-32768, Math.min(32767, Math.round(x)));
    const clampedY = Math.max(-32768, Math.min(32767, Math.round(y)));

    try {
      const psScript = `
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${clampedX}, ${clampedY})
      `;
      const res = await this.runPowerShell(psScript, options?.abortSignal);
      if (res.exitCode !== 0) {
        return { success: false, action: 'mouseMove', error: res.stderr || 'PowerShell mouseMove failed' };
      }
      return { success: true, action: 'mouseMove', details: { x, y } };
    } catch (err: any) {
      return { success: false, action: 'mouseMove', error: err.message };
    }
  }

  /**
   * Clicks at (x, y) with left, right, or middle mouse button.
   */
  public async mouseClick(
    x: number,
    y: number,
    options: { button?: 'left' | 'right' | 'middle'; doubleClick?: boolean; abortSignal?: AbortSignal } = {}
  ): Promise<InteractionResult> {
    const button = options.button || 'left';
    const double = Boolean(options.doubleClick);

    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { success: false, action: 'mouseClick', error: `Invalid coordinates: (${x}, ${y}). Coordinates must be finite numbers.` };
    }

    if (!this.isWindows) {
      return { success: false, action: 'mouseClick', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }

    const clampedX = Math.max(-32768, Math.min(32767, Math.round(x)));
    const clampedY = Math.max(-32768, Math.min(32767, Math.round(y)));

    try {
      let downFlag = 0x02; // MOUSEEVENTF_LEFTDOWN
      let upFlag = 0x04;   // MOUSEEVENTF_LEFTUP

      if (button === 'right') {
        downFlag = 0x08;
        upFlag = 0x10;
      } else if (button === 'middle') {
        downFlag = 0x20;
        upFlag = 0x40;
      }

      const psScript = `
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${clampedX}, ${clampedY})
        $sig = @'
[DllImport("user32.dll")]
public static extern void mouse_event(int dwFlags, int dx, int dy, int dwData, int dwExtraInfo);
'@
        Add-Type -MemberDefinition $sig -Name "Win32Mouse" -Namespace "Win32" -ErrorAction SilentlyContinue
        [Win32.Win32Mouse]::mouse_event(${downFlag}, 0, 0, 0, 0)
        [Win32.Win32Mouse]::mouse_event(${upFlag}, 0, 0, 0, 0)
        ${
          double
            ? `Start-Sleep -Milliseconds 50
               [Win32.Win32Mouse]::mouse_event(${downFlag}, 0, 0, 0, 0)
               [Win32.Win32Mouse]::mouse_event(${upFlag}, 0, 0, 0, 0)`
            : ''
        }
      `;

      const res = await this.runPowerShell(psScript, options.abortSignal);
      if (res.exitCode !== 0) {
        return { success: false, action: 'mouseClick', error: res.stderr || 'PowerShell mouseClick failed' };
      }
      return { success: true, action: 'mouseClick', details: { x, y, button, double } };
    } catch (err: any) {
      return { success: false, action: 'mouseClick', error: err.message };
    }
  }

  /**
   * Types text using keyboard input synthesis.
   */
  public async typeText(text: string, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'typeText', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }

    try {
      const isMultiline = text.includes('\n') || text.includes('\r');
      if (isMultiline) {
        const rawB64 = Buffer.from(text, 'utf-8').toString('base64');
        const psScript = `
          $rawBytes = [System.Convert]::FromBase64String('${rawB64}')
          $plainText = [System.Text.Encoding]::UTF8.GetString($rawBytes)
          Set-Clipboard -Value $plainText
          $ws = New-Object -ComObject WScript.Shell
          $ws.SendKeys('^v')
        `;
        const res = await this.runPowerShell(psScript, abortSignal);
        if (res.exitCode !== 0) {
          return { success: false, action: 'typeText', error: res.stderr || 'PowerShell typeText clipboard paste failed' };
        }
        return { success: true, action: 'typeText', details: { charactersCount: text.length, method: 'clipboardPaste' } };
      }

      const hasNonAscii = /[^\x20-\x7E]/.test(text);
      if (hasNonAscii) {
        return await this.typeTextUnicode(text, abortSignal);
      }

      // Escape special characters for SendKeys: { } [ ] + ^ % ~ ( ) in a single atomic pass
      const escaped = text
        .replace(/[{}]/g, (m) => `{${m}}`)
        .replace(/[\[\]+^%~()]/g, (m) => `{${m}}`);
      const b64 = Buffer.from(escaped, 'utf-8').toString('base64');

      const psScript = `
        $rawBytes = [System.Convert]::FromBase64String('${b64}')
        $sendText = [System.Text.Encoding]::UTF8.GetString($rawBytes)
        try {
          $ws = New-Object -ComObject WScript.Shell
          $ws.SendKeys($sendText)
        } catch {
          Add-Type -AssemblyName System.Windows.Forms
          [System.Windows.Forms.SendKeys]::SendWait($sendText)
        }
      `;

      const res = await this.runPowerShell(psScript, abortSignal);
      if (res.exitCode !== 0) {
        return { success: false, action: 'typeText', error: res.stderr || 'PowerShell typeText failed' };
      }
      return { success: true, action: 'typeText', details: { charactersCount: text.length } };
    } catch (err: any) {
      return { success: false, action: 'typeText', error: err.message };
    }
  }

  /**
   * Sends hotkey combination (e.g. key: 's', modifiers: ['ctrl']).
   */
  public async sendKey(key: string, modifiers: string[] = [], abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'sendKey', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }

    try {
      let prefix = '';
      for (const mod of modifiers) {
        const m = mod.toLowerCase();
        if (m === 'ctrl' || m === 'control') prefix += '^';
        else if (m === 'alt') prefix += '%';
        else if (m === 'shift') prefix += '+';
      }

      let keyToken = key;
      const upper = key.toUpperCase();
      if (upper === 'ESCAPE' || upper === 'ESC') {
        keyToken = '{ESC}';
      } else if (upper === 'SPACE') {
        keyToken = ' ';
      } else if (upper === 'PAGEUP' || upper === 'PGUP') {
        keyToken = '{PGUP}';
      } else if (upper === 'PAGEDOWN' || upper === 'PGDN') {
        keyToken = '{PGDN}';
      } else if (upper === 'HOME') {
        keyToken = '{HOME}';
      } else if (upper === 'END') {
        keyToken = '{END}';
      } else if (['ENTER', 'TAB', 'BACKSPACE', 'DELETE', 'UP', 'DOWN', 'LEFT', 'RIGHT', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'].includes(upper)) {
        keyToken = `{${upper}}`;
      }

      const stroke = `${prefix}${keyToken}`;
      const b64 = Buffer.from(stroke, 'utf-8').toString('base64');
      const psScript = `
        $rawBytes = [System.Convert]::FromBase64String('${b64}')
        $sendStroke = [System.Text.Encoding]::UTF8.GetString($rawBytes)
        try {
          $ws = New-Object -ComObject WScript.Shell
          $ws.SendKeys($sendStroke)
        } catch {
          Add-Type -AssemblyName System.Windows.Forms
          [System.Windows.Forms.SendKeys]::SendWait($sendStroke)
        }
      `;

      const res = await this.runPowerShell(psScript, abortSignal);
      if (res.exitCode !== 0) {
        return { success: false, action: 'sendKey', error: res.stderr || 'PowerShell sendKey failed' };
      }
      return { success: true, action: 'sendKey', details: { stroke, key, modifiers } };
    } catch (err: any) {
      return { success: false, action: 'sendKey', error: err.message };
    }
  }

  /**
   * Helper to execute PowerShell scripts via stdin streaming,
   * bypassing the 8191-character Windows command-line limit and preventing command injection hazards.
   * Supports configurable execution timeouts up to 300s+, rolling memory buffer caps, and process-tree termination.
   */
  public runPowerShell(
    script: string,
    abortSignal?: AbortSignal,
    options?: { timeoutMs?: number; maxBufferBytes?: number }
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (abortSignal?.aborted) {
      return Promise.resolve({ stdout: '', stderr: 'PowerShell execution cancelled by operator via AbortSignal', exitCode: 1 });
    }

    const configuredTimeout = options?.timeoutMs
      ?? (process.env.KIN_POWERSHELL_TIMEOUT_MS ? parseInt(process.env.KIN_POWERSHELL_TIMEOUT_MS, 10) : undefined)
      ?? 30000;
    const effectiveTimeout = Math.max(1000, Math.min(configuredTimeout, 300000));
    const maxBuffer = options?.maxBufferBytes ?? (4 * 1024 * 1024);

    return new Promise((resolve) => {
      const child = childProcess.spawn(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
        {
          windowsHide: true,
        }
      );

      let stdout = '';
      let stderr = '';
      let killed = false;

      const killProcessTree = () => {
        try {
          if (child.pid) {
            if (this.isWindows) {
              try {
                childProcess.execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
              } catch (killErr) {
                console.debug("[desktop_controller] taskkill tree termination fallback:", killErr);
                try {
                  child.kill('SIGKILL');
                } catch (err) { console.debug("[desktop_controller] Suppressed exception in catch block:", err); }
              }
            } else {
              try {
                childProcess.execSync(`pkill -P ${child.pid}`, { stdio: 'ignore' });
              } catch (err) { console.debug("[desktop_controller] Suppressed exception in catch block:", err); }
              try {
                child.kill('SIGKILL');
              } catch (err) { console.debug("[desktop_controller] Suppressed exception in catch block:", err); }
            }
          }
        } catch (termErr: unknown) {
          const message = termErr instanceof Error ? termErr.message : String(termErr);
          console.warn('[KIN DESKTOP] Process termination notice:', message);
        }
      };

      let abortListener: (() => void) | undefined;

      const timer = setTimeout(() => {
        if (killed) return;
        killed = true;
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
        killProcessTree();
        resolve({
          stdout: stdout || '',
          stderr: stderr ? `${stderr}\nPowerShell execution timed out after ${effectiveTimeout}ms` : `PowerShell execution timed out after ${effectiveTimeout}ms`,
          exitCode: 124,
        });
      }, effectiveTimeout);

      if (abortSignal) {
        abortListener = () => {
          if (killed) return;
          killed = true;
          clearTimeout(timer);
          killProcessTree();
          resolve({ stdout: '', stderr: 'PowerShell execution cancelled by operator via AbortSignal', exitCode: 1 });
        };
        abortSignal.addEventListener('abort', abortListener, { once: true });
      }

      child.stdout.on('data', (d) => {
        if (stdout.length < maxBuffer) {
          stdout += d.toString('utf-8');
          if (stdout.length > maxBuffer) {
            stdout = stdout.slice(0, maxBuffer) + '\n[Truncated: output buffer exceeded limit]';
          }
        }
      });

      child.stderr.on('data', (d) => {
        if (stderr.length < maxBuffer) {
          stderr += d.toString('utf-8');
          if (stderr.length > maxBuffer) {
            stderr = stderr.slice(0, maxBuffer) + '\n[Truncated: error buffer exceeded limit]';
          }
        }
      });

      child.on('close', (code) => {
        if (killed) return;
        clearTimeout(timer);
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
        resolve({
          stdout: stdout || '',
          stderr: stderr || '',
          exitCode: code ?? 0,
        });
      });

      child.stdin.on('error', (err) => {
        console.debug('[DesktopController] Suppressed child stdin error:', err);
      });

      child.on('error', (err) => {
        if (killed) return;
        clearTimeout(timer);
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
        resolve({
          stdout: '',
          stderr: err.message,
          exitCode: 1,
        });
      });

      try {
      child.stdin.write(script, 'utf-8');
        child.stdin.end();
      } catch (writeErr: any) {
        clearTimeout(timer);
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
        resolve({
          stdout: '',
          stderr: writeErr.message,
          exitCode: 1,
        });
      }
    });
  }

  /**
   * DPI-aware Windows UI Automation tree inspection with Set-of-Mark bounding rects.
   */
  public async inspectUiTree(maxNodes: number = 40, abortSignal?: AbortSignal): Promise<{ success: boolean; elements: Array<{ somId: number; name: string; controlType: string; rect: { x: number; y: number; width: number; height: number } }>; error?: string }> {
    if (!this.isWindows) {
      return { success: false, elements: [], error: 'UIA tree inspection is only supported on Windows.' };
    }
    const limit = Math.min(Math.max(Number(maxNodes) || 40, 1), 100);
    const psScript = `
      Add-Type -AssemblyName UIAutomationClient
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class KinDpi {
          [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        }
"@
      try { [KinDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch ($dpiErr) { $null = $dpiErr }
      $root = [System.Windows.Automation.AutomationElement]::RootElement
      $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $results = @()
      $maxDepth = 5
      $maxVisited = 600
      $visited = 0
      $queue = New-Object System.Collections.Generic.Queue[object]
      $firstWin = $walker.GetFirstChild($root)
      while ($firstWin -ne $null -and $visited -lt $maxVisited) {
        $queue.Enqueue(@{ node = $firstWin; depth = 0 })
        $visited++
        $firstWin = $walker.GetNextSibling($firstWin)
      }
      while ($queue.Count -gt 0 -and $results.Count -lt ${limit} -and $visited -lt $maxVisited) {
        $item = $queue.Dequeue()
        $el = $item.node
        $depth = [int]$item.depth
        try {
          $r = $el.Current.BoundingRectangle
          $elName = $el.Current.Name
          if ($r.Width -gt 0 -and $r.Height -gt 0 -and -not [string]::IsNullOrWhiteSpace($elName)) {
            $results += [PSCustomObject]@{
              somId = $results.Count + 1
              name = $elName.Substring(0, [Math]::Min(80, $elName.Length))
              controlType = $el.Current.ControlType.ProgrammaticName
              rect = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height }
            }
          }
        } catch ($uiaErr) { $null = $uiaErr }
        if ($depth -lt $maxDepth -and $results.Count -lt ${limit}) {
          try {
            $child = $walker.GetFirstChild($el)
            while ($child -ne $null -and $visited -lt $maxVisited) {
              $queue.Enqueue(@{ node = $child; depth = $depth + 1 })
              $visited++
              $child = $walker.GetNextSibling($child)
            }
          } catch ($walkErr) { $null = $walkErr }
        }
      }
      $results | ConvertTo-Json -Depth 4 -Compress
    `;
    const res = await this.runPowerShell(psScript, abortSignal);
    if (res.exitCode !== 0) {
      return { success: false, elements: [], error: res.stderr || 'UIA inspection failed' };
    }
    try {
      const parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : [];
      return { success: true, elements: Array.isArray(parsed) ? parsed : [parsed] };
    } catch (parseErr: any) {
      return {
        success: false,
        elements: [],
        error: `Invalid UIA tree JSON output: ${parseErr?.message || String(parseErr)}`,
      };
    }
  }

  /**
   * Unicode-safe Windows SendInput KEYEVENTF_UNICODE typing with Per-Monitor v2 DPI awareness.
   */
  public async typeTextUnicode(text: string, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'typeTextUnicode', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }
    const b64 = Buffer.from(text, 'utf-8').toString('base64');
    const psScript = `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class KinInput {
          [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
          [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
          [StructLayout(LayoutKind.Explicit)] public struct INPUT {
            [FieldOffset(0)] public uint type;
            [FieldOffset(8)] public MOUSEINPUT mi;
            [FieldOffset(8)] public KEYBDINPUT ki;
          }
          [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
          [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
          public static void SendUnicode(string s) {
            try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch (Exception ex) { System.Diagnostics.Debug.WriteLine(ex.Message); }
            foreach (char c in s) {
              INPUT[] inp = new INPUT[2];
              inp[0].type = 1; inp[0].ki.wScan = c; inp[0].ki.dwFlags = 0x0004;
              inp[1].type = 1; inp[1].ki.wScan = c; inp[1].ki.dwFlags = 0x0004 | 0x0002;
              SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
            }
          }
        }
"@
      $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
      [KinInput]::SendUnicode($txt)
    `;
    const res = await this.runPowerShell(psScript, abortSignal);
    if (res.exitCode !== 0) {
      return { success: false, action: 'typeTextUnicode', error: res.stderr || 'SendInput KEYEVENTF_UNICODE failed' };
    }
    return { success: true, action: 'typeTextUnicode', details: { charactersCount: text.length, method: 'SendInputUnicode' } };
  }

  public async scroll(deltaY: number, deltaX: number = 0, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'scroll', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }
    if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)) {
      return { success: false, action: 'scroll', error: 'Invalid scroll deltas: deltaX and deltaY must be finite numbers.' };
    }
    const dy = Math.round(deltaY);
    const dx = Math.round(deltaX);
    const psScript = `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class KinScroll {
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, IntPtr dwExtraInfo);
        }
"@
      if (${dy} -ne 0) { [KinScroll]::mouse_event(0x0800, 0, 0, ${dy}, [IntPtr]::Zero) }
      if (${dx} -ne 0) { [KinScroll]::mouse_event(0x1000, 0, 0, ${dx}, [IntPtr]::Zero) }
    `;
    const res = await this.runPowerShell(psScript, abortSignal);
    return res.exitCode === 0
      ? { success: true, action: 'scroll', details: { deltaX: dx, deltaY: dy } }
      : { success: false, action: 'scroll', error: res.stderr || 'Scroll failed' };
  }

  public async drag(fromX: number, fromY: number, toX: number, toY: number, abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'drag', error: 'Desktop GUI automation is only supported on Windows host environments.' };
    }
    if (![fromX, fromY, toX, toY].every(Number.isFinite)) {
      return { success: false, action: 'drag', error: 'Invalid drag coordinates: all coordinates must be finite numbers.' };
    }
    const psScript = `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class KinDrag {
          [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, IntPtr dwExtraInfo);
        }
"@
      try { [KinDrag]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch ($dragErr) { $null = $dragErr }
      [KinDrag]::SetCursorPos(${Math.round(fromX)}, ${Math.round(fromY)}) | Out-Null
      [KinDrag]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      [KinDrag]::SetCursorPos(${Math.round(toX)}, ${Math.round(toY)}) | Out-Null
      Start-Sleep -Milliseconds 60
      [KinDrag]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
    `;
    const res = await this.runPowerShell(psScript, abortSignal);
    return res.exitCode === 0
      ? { success: true, action: 'drag', details: { fromX, fromY, toX, toY } }
      : { success: false, action: 'drag', error: res.stderr || 'Drag failed' };
  }

  public async getCursorPosition(abortSignal?: AbortSignal): Promise<InteractionResult> {
    if (!this.isWindows) {
      return { success: false, action: 'cursor_position', error: 'Cursor position query is only supported on Windows.' };
    }
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $pt = [System.Windows.Forms.Cursor]::Position
      @{ x = $pt.X; y = $pt.Y } | ConvertTo-Json -Compress
    `;
    const res = await this.runPowerShell(psScript, abortSignal);
    if (res.exitCode !== 0) {
      return { success: false, action: 'cursor_position', error: res.stderr || 'Failed to query cursor position' };
    }
    try {
      const parsed = JSON.parse(res.stdout.trim());
      return { success: true, action: 'cursor_position', details: { x: parsed.x, y: parsed.y } };
    } catch {
      return { success: false, action: 'cursor_position', error: 'Invalid cursor position output' };
    }
  }
}
