import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { inject } from 'postject';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const coreDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(coreDir, '..');
const tauriBinariesDir = path.resolve(rootDir, 'src-tauri', 'binaries');
const coreBinariesDir = path.resolve(coreDir, 'binaries');

execFileSync(process.execPath, [path.join(rootDir, 'scripts', 'check-node.cjs')], { stdio: 'inherit' });
console.log('[KIN PACKAGE] Packaging @kin/core standalone binary sidecar...');

// 1. Ensure dist exists
const startDaemonPath = path.resolve(coreDir, 'dist', 'start_daemon.js');
const standardConnectorSourcePath = path.resolve(coreDir, 'dist', 'execution', 'standard_connector_source.js');
const schemaSrc = path.join(coreDir, 'src', 'storage', 'schema.sql');
const workerQuickJsSrc = path.join(coreDir, 'src', 'execution', 'worker_quickjs.ts');
const includeUiAssets = !process.argv.includes('--no-ui') && process.env.KIN_SEA_NO_UI !== '1';
const uiDistDir = path.join(rootDir, 'ui', 'dist');
const packageInputs = [schemaSrc, workerQuickJsSrc];
if (includeUiAssets) packageInputs.push(path.join(uiDistDir, 'index.html'));
for (const input of packageInputs) {
  const stat = fs.statSync(input, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) throw new Error(`Missing or empty required package input: ${input}`);
}
if (!fs.existsSync(startDaemonPath) || !fs.existsSync(standardConnectorSourcePath)) {
  console.log('[KIN PACKAGE] Building core TypeScript files first...');
  execSync('npm run build', { cwd: coreDir, stdio: 'inherit' });
}

// 2. Ensure destination directories exist
fs.mkdirSync(tauriBinariesDir, { recursive: true });
fs.mkdirSync(coreBinariesDir, { recursive: true });

// 3. Determine target triple
const platform = process.platform;
const arch = process.arch;

let targetTriple = '';
let binaryExt = '';

if (platform === 'win32') {
  targetTriple = arch === 'x64' ? 'x86_64-pc-windows-msvc' : `${arch}-pc-windows-msvc`;
  binaryExt = '.exe';
} else if (platform === 'darwin') {
  targetTriple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
} else if (platform === 'linux') {
  targetTriple = arch === 'x64' ? 'x86_64-unknown-linux-gnu' : (arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : `${arch}-unknown-linux-gnu`);
} else {
  targetTriple = `${arch}-unknown-${platform}`;
}

let rustcHost = '';
try {
  const rustcInfo = execFileSync('rustc', ['-vV'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  const match = rustcInfo.match(/host:\s*([^\s]+)/);
  if (match) {
    rustcHost = match[1].trim();
  }
} catch {}

const nativeTriple = rustcHost || targetTriple;
const tauriBinaryNames = new Set([
  `kin-core${binaryExt}`,
  `kin-core-${nativeTriple}${binaryExt}`,
  `kin-core-${targetTriple}${binaryExt}`,
]);
const coreBinaryNames = new Set([
  `kin-core${binaryExt}`,
  `kin-core-${nativeTriple}${binaryExt}`,
]);

function pruneStaleBinaries(dir, allowedNames) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('kin-core')) continue;
    if (allowedNames.has(entry.name)) continue;
    const stalePath = path.join(dir, entry.name);
    try {
      fs.unlinkSync(stalePath);
      console.log(`[KIN PACKAGE] Pruned stale sidecar binary: ${stalePath}`);
    } catch (err) {
      console.warn(`[KIN PACKAGE] Could not prune stale binary ${entry.name}:`, err.message);
    }
  }
}

pruneStaleBinaries(tauriBinariesDir, tauriBinaryNames);
pruneStaleBinaries(coreBinariesDir, coreBinaryNames);

console.log(`[KIN PACKAGE] Target binary variants:`, {
  tauri: Array.from(tauriBinaryNames),
  core: Array.from(coreBinaryNames),
});

// 4. Bundle with the local, lockfile-pinned build dependencies.
const bundledDaemonPath = path.resolve(coreDir, 'dist', 'bundle_daemon.cjs');
const { STANDARD_CONNECTOR_FLAG, STANDARD_CONNECTOR_SOURCE } = await import(pathToFileURL(standardConnectorSourcePath));
fs.writeFileSync(path.resolve(coreDir, 'dist', 'standard_connector_entry.mjs'), STANDARD_CONNECTOR_SOURCE);
const seaEntryPath = path.resolve(coreDir, 'dist', 'sea_entry.mjs');
fs.writeFileSync(seaEntryPath, `
const entry = process.argv.length === 3 && process.argv[2] === ${JSON.stringify(STANDARD_CONNECTOR_FLAG)}
  ? import('./standard_connector_entry.mjs')
  : import('./start_daemon.js');
entry.catch(error => {
  console.error(error);
  process.exitCode = 1;
});
`);
const bundleOptions = {
  absWorkingDir: coreDir,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'info',
  // The embedded CommonJS modules have no ESM URL. Use their existing directory fallbacks.
  define: { 'import.meta.url': 'undefined' },
};
console.log('[KIN PACKAGE] Bundling core daemon with esbuild for SEA embedding...');
buildSync({ ...bundleOptions, entryPoints: [seaEntryPath], outfile: bundledDaemonPath });

const workerQuickJsBundle = path.resolve(coreDir, 'dist', 'worker_quickjs.cjs');
console.log('[KIN PACKAGE] Pre-bundling QuickJS worker (worker_quickjs.cjs)...');
buildSync({ ...bundleOptions, entryPoints: [workerQuickJsSrc], outfile: workerQuickJsBundle, target: 'node20' });

const seaConfigPath = path.resolve(coreDir, 'sea-config.json');
const seaBlobPath = path.resolve(coreDir, 'sea-prep.blob');
const seaAssets = { 'worker_quickjs.cjs': path.relative(coreDir, workerQuickJsBundle).replace(/\\/g, '/') };
if (includeUiAssets) {
  const walkUi = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkUi(full);
      } else if (entry.isFile()) {
        const rel = path.relative(uiDistDir, full).replace(/\\/g, '/');
        seaAssets[`ui/dist/${rel}`] = path.relative(coreDir, full).replace(/\\/g, '/');
      }
    }
  };
  walkUi(uiDistDir);
}

const seaConfig = {
  main: path.relative(coreDir, bundledDaemonPath).replace(/\\/g, '/'),
  output: path.relative(coreDir, seaBlobPath).replace(/\\/g, '/'),
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets: seaAssets,
};

fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf-8');

console.log('[KIN PACKAGE] Generating Node SEA blob...');
try {
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { cwd: coreDir, stdio: 'inherit' });
} catch (e) {
  console.error('[KIN PACKAGE] SEA blob generation failed:', e.message);
  throw e;
}

if (!fs.existsSync(seaBlobPath)) {
  throw new Error(`[KIN PACKAGE] SEA blob missing at: ${seaBlobPath}`);
}

// 5. Create native sidecar binary via single-shot postject template
const nodeExecutable = process.execPath;
const templateBinary = path.resolve(coreBinariesDir, `kin-core-template${binaryExt}`);
function resolveWindowsSignTool() {
  const configuredPath = process.env.TAURI_WINDOWS_SIGNTOOL_PATH;
  if (configuredPath) return configuredPath;

  const programFiles = process.env['ProgramFiles(x86)'] || process.env.ProgramFiles;
  if (programFiles) {
    const sdkBin = path.join(programFiles, 'Windows Kits', '10', 'bin');
    if (fs.existsSync(sdkBin)) {
      const versions = fs.readdirSync(sdkBin)
        .filter(name => /^\d+\.\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      const sdkArch = arch === 'ia32' ? 'x86' : arch;
      for (const version of versions) {
        const exe = path.join(sdkBin, version, sdkArch, 'signtool.exe');
        if (fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) return exe;
      }
    }
  }
  return 'signtool.exe';
}

const signTool = platform === 'win32' ? resolveWindowsSignTool() : undefined;

try {
  fs.copyFileSync(nodeExecutable, templateBinary);

  // Pre-injection signature removal to prevent PE / Mach-O header issues
  if (platform === 'win32') {
    try {
      execFileSync(signTool, ['remove', '/s', templateBinary], { stdio: 'ignore' });
    } catch (error) {
      if (error.code === 'ENOENT' && !process.env.TAURI_WINDOWS_SIGNTOOL_PATH) {
        console.log('[KIN PACKAGE] Windows SDK SignTool unavailable. Node SEA allows injection without prior signature removal.');
      } else {
        console.warn('[KIN PACKAGE] SignTool could not remove the template signature.', error.message);
      }
    }
  } else if (platform === 'darwin') {
    try {
      execFileSync('codesign', ['--remove-signature', templateBinary], { stdio: 'ignore' });
    } catch {}
  }

  console.log('[KIN PACKAGE] Injecting SEA blob into base binary template...');
  await inject(templateBinary, 'NODE_SEA_BLOB', fs.readFileSync(seaBlobPath), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  console.log('[KIN PACKAGE] SEA blob successfully injected into base template.');

  // Post-injection signature handling
  if (platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', '--force', templateBinary], { stdio: 'inherit' });
  } else if (platform === 'win32' && (process.env.WIN_SIGN_THUMBPRINT || process.env.WIN_SIGN_CERT)) {
    try {
      const certificate = process.env.WIN_SIGN_THUMBPRINT
        ? ['/sha1', process.env.WIN_SIGN_THUMBPRINT]
        : ['/f', process.env.WIN_SIGN_CERT, '/p', process.env.WIN_SIGN_PASS || ''];
      execFileSync(signTool, [
        'sign', '/fd', 'SHA256', '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256',
        ...certificate, templateBinary,
      ], { stdio: 'ignore' });
      execFileSync(signTool, ['verify', '/pa', templateBinary], { stdio: 'ignore' });
      console.log('[KIN PACKAGE] Successfully code-signed Windows binary template.');
    } catch {
      throw new Error('Windows sidecar signing or signature verification failed. Check the configured certificate and signing tools.');
    }
  }

  const destinations = [];
  for (const name of tauriBinaryNames) {
    destinations.push(path.resolve(tauriBinariesDir, name));
  }
  for (const name of coreBinaryNames) {
    destinations.push(path.resolve(coreBinariesDir, name));
  }

  for (const dest of destinations) {
    try {
      fs.copyFileSync(templateBinary, dest);
      if (platform !== 'win32') {
        fs.chmodSync(dest, 0o755);
      }
      const stat = fs.statSync(dest);
      console.log(`[KIN PACKAGE] Successfully populated sidecar binary: ${dest} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
    } catch (err) {
      console.error(`[KIN PACKAGE] Error copying sidecar binary to ${dest}:`, err.message);
      throw err;
    }
  }
} finally {
  if (fs.existsSync(templateBinary)) {
    try { fs.unlinkSync(templateBinary); } catch {}
  }
  if (fs.existsSync(seaBlobPath)) {
    try { fs.unlinkSync(seaBlobPath); } catch {}
  }
  if (fs.existsSync(seaConfigPath)) {
    try { fs.unlinkSync(seaConfigPath); } catch {}
  }
}

// Copy schema.sql into distribution folders
const distStorageDir = path.join(coreDir, 'dist', 'storage');
fs.mkdirSync(distStorageDir, { recursive: true });
for (const destination of [tauriBinariesDir, coreBinariesDir, distStorageDir]) {
  fs.copyFileSync(schemaSrc, path.join(destination, 'schema.sql'));
}

console.log('[KIN PACKAGE] Sidecar packaging complete.');
