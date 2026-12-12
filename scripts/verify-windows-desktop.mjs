import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { windowsAccountEnvironment } from './lib/windows-account-environment.mjs';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32', 'This check needs Windows and the installed WebView2 runtime.');

async function loopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
  await response.body?.cancel();
  return response.status;
}

const checkWindow = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class KinWindowVisibility {
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool IsWindowVisible(IntPtr handle);
}
'@
$targetProcess = Get-Process -Id ([int]$env:KIN_TEST_DESKTOP_PID)
function Find-KinControl([string]$label, [string]$type) {
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  do {
    $targetProcess.Refresh()
    $handle = $targetProcess.MainWindowHandle
    if ($handle -ne [IntPtr]::Zero) {
      try {
        $root = [Windows.Automation.AutomationElement]::FromHandle($handle)
        $name = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $label, [Windows.Automation.PropertyConditionFlags]::IgnoreCase)
        $kind = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::$type)
        $filter = [Windows.Automation.AndCondition]::new($name, $kind)
        $element = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $filter)
        if ($element -and $element.Current.IsEnabled -and -not $element.Current.IsOffscreen) { return $element }
      } catch [Windows.Automation.ElementNotAvailableException] {}
    }
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "The desktop window did not expose '$label' as a visible, enabled $type."
}
function Invoke-KinButton([string]$label) {
  $control = Find-KinControl $label 'Button'
  $control.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
if ($env:KIN_TEST_DESKTOP_PORT_CONFLICT) {
  [void](Find-KinControl "Port $env:KIN_TEST_DESKTOP_PORT_CONFLICT is already in use. Close the other listener or start KIN with a different KIN_PORT." 'Text')
  return
}
if ($env:KIN_TEST_DESKTOP_RETRY) {
  Invoke-KinButton 'Reconnect Now'
  return
}
Invoke-KinButton 'Continue to Workspace'
[void](Find-KinControl $env:KIN_TEST_DESKTOP_WORKSPACE 'Text')
Invoke-KinButton 'Settings AUTO'
Invoke-KinButton 'Cloud Egress Consent'
[void](Find-KinControl 'Cloud Egress Disabled' 'Text')
if ($env:KIN_TEST_DESKTOP_UPDATE_CHECK) {
  Invoke-KinButton 'Diagnostics & System'
  Invoke-KinButton 'Check for updates'
  [void](Find-KinControl 'Allow cloud egress before checking GitHub for releases.' 'Text')
}
Invoke-KinButton 'Close Settings'
$targetProcess.Refresh()
$visibleHandle = $targetProcess.MainWindowHandle
if ($visibleHandle -eq [IntPtr]::Zero -or -not [KinWindowVisibility]::IsWindowVisible($visibleHandle)) {
  throw 'Could not identify the visible desktop window before closing it.'
}
Invoke-KinButton 'Close Window'
$deadline = [DateTime]::UtcNow.AddSeconds(5)
do {
  $targetProcess.Refresh()
  if ($targetProcess.HasExited) { throw 'Closing the window stopped the desktop instead of hiding it.' }
  if (-not [KinWindowVisibility]::IsWindowVisible($visibleHandle)) { return }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The desktop window did not hide to the tray.'
`;

const temp = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(temp, 'kin-native-smoke-'));
const installed = path.join(fixture, 'application');
const workspace = path.join(fixture, 'workspace');
const profile = path.join(fixture, 'profile');
const desktop = path.join(installed, 'kin-desktop.exe');
const sidecar = path.join(installed, 'kin-core.exe');
let child;
let closed;
let occupied;
let diagnostics = '';

try {
  const args = process.argv.slice(2);
  const updateCheck = args.includes('--update-check');
  if (updateCheck) args.splice(args.indexOf('--update-check'), 1);
  const portConflict = args.includes('--occupied-port');
  if (portConflict) args.splice(args.indexOf('--occupied-port'), 1);
  await Promise.all([mkdir(installed), mkdir(workspace), mkdir(profile)]);
  await Promise.all([
    copyFile(path.resolve(args[0] ?? 'src-tauri/target/release/kin-desktop.exe'), desktop),
    copyFile(path.resolve(args[1] ?? 'src-tauri/binaries/kin-core.exe'), sidecar),
  ]);
  let receivedBytes = 0;
  if (portConflict) {
    occupied = createServer(socket => socket.on('data', chunk => {
      receivedBytes += chunk.length;
      socket.destroy();
    }));
    await new Promise((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', resolve);
    });
  }
  const port = occupied ? occupied.address().port : await loopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  child = spawn(desktop, [], {
    cwd: workspace,
    windowsHide: true,
    env: {
      ...windowsAccountEnvironment(), PATH: path.join(systemRoot, 'System32'),
      HOME: fixture, TEMP: fixture, TMP: fixture,
      KIN_DATA_DIR: profile, KIN_DEFAULT_REPO_PATH: workspace, KIN_PORT: String(port),
      KIN_HEADLESS: 'true', KIN_ISOLATE_OLLAMA: 'true',
      WEBVIEW2_USER_DATA_FOLDER: path.join(fixture, 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--force-renderer-accessibility',
    },
  });
  let spawnError;
  child.once('error', error => { spawnError = error; });
  closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  child.stdin.end();

  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const inspector = path.join(fixture, 'check-window.ps1');
  await writeFile(inspector, checkWindow);
  const inspect = env => promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-File', inspector], {
    windowsHide: true, timeout: 55_000,
    env: { ...process.env, KIN_TEST_DESKTOP_PID: String(child.pid), KIN_TEST_DESKTOP_WORKSPACE: workspace, ...env },
  });
  if (occupied) {
    await inspect({ KIN_TEST_DESKTOP_PORT_CONFLICT: String(port) });
    await new Promise((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
    assert.equal(receivedBytes, 0, 'Desktop must not send requests to the other listener.');
    await inspect({ KIN_TEST_DESKTOP_RETRY: '1' });
  }

  let healthStatus;
  for (let attempt = 0; attempt < 100 && healthStatus !== 200; attempt++) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Desktop exited during startup.');
    healthStatus = await get(`${origin}/api/health`).catch(() => undefined);
    if (healthStatus !== 200) await delay(150);
  }
  assert.equal(healthStatus, 200, 'The isolated sidecar must start on the selected port.');
  assert.equal(await get(`${origin}/api/state`), 401, 'The daemon still requires a token outside the WebView.');
  await inspect(updateCheck ? { KIN_TEST_DESKTOP_UPDATE_CHECK: '1' } : {});
  assert.equal(await get(`${origin}/api/health`), 200, 'The sidecar continues running while the shell is in the tray.');
  assert.ok(child.kill(), 'Terminate the disposable shell to check Job Object cleanup.');
  assert.ok(await Promise.race([closed, delay(5000, null, { ref: false })]));
  let listening = true;
  for (let attempt = 0; attempt < 30 && listening; attempt++) {
    listening = Boolean(await get(`${origin}/api/health`).catch(() => undefined));
    if (listening) await delay(150);
  }
  assert.equal(listening, false, 'The supervised sidecar must exit with the desktop process.');
  console.log('Windows desktop verified: first-run onboarding, authenticated workspace and egress settings, close to tray, and sidecar cleanup.');
  if (updateCheck) console.log('Update check verified in WebView2 with cloud egress disabled.');
  if (portConflict) console.log('Occupied-port recovery verified. The error stayed visible, the other listener received no request, and Reconnect Now started KIN Core.');
} catch (error) {
  for (const filename of ['kin-desktop.log', 'kin-core.log']) {
    const log = await readFile(path.join(profile, filename), 'utf8').catch(() => '');
    if (log) console.error(log.slice(-4000));
  }
  if (diagnostics) console.error(diagnostics);
  throw error;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  if (closed) await closed;
  if (occupied?.listening) await new Promise(resolve => occupied.close(resolve));
  const safe = await realpath(fixture);
  assert.equal(path.dirname(safe), temp);
  assert.match(path.basename(safe), /^kin-native-smoke-/);
  await rm(safe, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
