import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

let globalRepoRoot: string | null = null;

export function setup(): void {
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
  if (globalRepoRoot) {
    try {
      fs.rmSync(globalRepoRoot, { recursive: true, force: true });
    } catch {}
    globalRepoRoot = null;
  }
}
