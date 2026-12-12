import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

let globalRepoRoot: string | null = null;
let profileRoot: string | null = null;
const savedProfileEnv: Record<string, string | undefined> = {};

export function setup(): void {
  profileRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kin-vitest-profile-'));
  for (const name of ['KIN_DATA_DIR', 'KIN_VAULT_KEY']) savedProfileEnv[name] = process.env[name];
  process.env.KIN_DATA_DIR = profileRoot;
  delete process.env.KIN_VAULT_KEY;
  if (!process.env.KIN_DEFAULT_REPO_PATH) {
    globalRepoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vitest-default-repo-'));
    execSync('git init --initial-branch=main', { cwd: globalRepoRoot, stdio: 'ignore' });
    execSync('git config user.email "test@kin.local"', { cwd: globalRepoRoot, stdio: 'ignore' });
    execSync('git config user.name "KIN Test"', { cwd: globalRepoRoot, stdio: 'ignore' });
    fs.writeFileSync(path.join(globalRepoRoot, 'README.md'), '# Vitest Default Repo\n', 'utf-8');
    execSync('git add README.md && git commit -m "init"', { cwd: globalRepoRoot, stdio: 'ignore' });
    process.env.KIN_DEFAULT_REPO_PATH = globalRepoRoot;
  }
}

export function teardown(): void {
  for (const [name, value] of Object.entries(savedProfileEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (profileRoot) {
    const resolved = fs.realpathSync(profileRoot);
    if (path.dirname(resolved) === fs.realpathSync(os.tmpdir()) && path.basename(resolved).startsWith('kin-vitest-profile-')) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
    profileRoot = null;
  }
  if (globalRepoRoot) {
    try {
      fs.rmSync(globalRepoRoot, { recursive: true, force: true });
    } catch {}
    globalRepoRoot = null;
  }
}
