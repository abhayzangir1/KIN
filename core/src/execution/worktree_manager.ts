// ============================================================================
// KIN GIT WORKTREE MANAGER
// Jails concurrent coding agents to isolated git worktrees.
// Enforces post-merge prune (git worktree remove --force && git worktree prune).
// ============================================================================

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathWithinRoot, isSameFsPath } from '../security/path_jail.js';

const execFileAsync = promisify(execFile);

export class AsyncMutex {
  private queue = Promise.resolve();

  public async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ticket = this.queue.then(() => fn());
    this.queue = this.queue.then(() => wait).catch(() => {});
    try {
      return await ticket;
    } finally {
      release!();
    }
  }
}

export interface WorktreeProvisionResult {
  worktreePath: string;
  branch: string;
  isShadowRepo: boolean;
}

export interface MergeResult {
  success: boolean;
  cleanMerge: boolean;
  conflictFiles?: string[];
  commitSha?: string;
  error?: string;
}

export class WorktreeManager {
  private static mergeMutex = new AsyncMutex();
  private readonly projectRoot: string;
  private readonly worktreesDir: string;

  constructor(projectRoot: string) {
    this.projectRoot = fs.realpathSync.native(projectRoot);
    this.worktreesDir = path.join(this.projectRoot, '.kin', 'worktrees');

    if (!fs.existsSync(this.worktreesDir)) {
      const stateRoot = path.dirname(this.worktreesDir);
      if (fs.existsSync(stateRoot) && !isSameFsPath(stateRoot, fs.realpathSync(stateRoot))) {
        throw new Error('The worktree state directory must not be redirected.');
      }
      fs.mkdirSync(this.worktreesDir, { recursive: true });
    }
    this.assertManagedWorktreePath(path.join(this.worktreesDir, 'worktree-check'));
  }

  private assertManagedWorktreePath(worktreePath: string): void {
    const candidate = path.resolve(worktreePath);
    if (!path.isAbsolute(worktreePath) || !isSameFsPath(path.dirname(candidate), this.worktreesDir) ||
        !isSameFsPath(fs.realpathSync(this.worktreesDir), this.worktreesDir) ||
        !isPathWithinRoot(candidate, this.worktreesDir) ||
        (fs.existsSync(candidate) && !isSameFsPath(fs.realpathSync(candidate), candidate))) {
      throw new Error('Expected a worktree directly under the managed worktree directory.');
    }
  }

  private assertSafeGitRef(ref: string, label: string = 'git ref'): string {
    const trimmed = String(ref || '').trim();
    if (!trimmed || trimmed.startsWith('-')) {
      throw new Error(`Invalid ${label}: '${ref}' must not be empty or start with '-'`);
    }
    return trimmed;
  }

  /**
   * Provisions an isolated git worktree for a task.
   * If projectRoot is not a git repo, initializes an internal shadow git repo.
   */
  public async provisionWorktree(taskId: string, slug: string = 'worker'): Promise<WorktreeProvisionResult> {
    const isGit = await this.checkIsGitRepo(this.projectRoot);
    let workingRepoRoot = this.projectRoot;
    let isShadow = false;

    if (!isGit) {
      workingRepoRoot = await this.ensureShadowGitRepo(this.projectRoot);
      isShadow = true;
    }

    const cleanTaskId = String(taskId || 'task')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/^-+|-+$/g, '') || 'task';
    const cleanSlug = String(slug || 'work')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'work';
    const branchName = this.assertSafeGitRef(`feat/kin-${cleanTaskId}-${cleanSlug}`, 'branchName');
    const worktreePath = path.resolve(this.worktreesDir, `${cleanTaskId}-${cleanSlug}`);
    this.assertManagedWorktreePath(worktreePath);

    if (fs.existsSync(worktreePath)) {
      throw new Error(`A worktree for '${cleanTaskId}' already exists and may contain recoverable changes.`);
    }

    // git worktree add -b <branchName> -- <worktreePath> HEAD
    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branchName, '--', worktreePath, 'HEAD'], {
        cwd: workingRepoRoot,
      });
    } catch (e: any) {
      // If branch already exists, add worktree without -b
      if (e.message && e.message.includes('already exists')) {
        await execFileAsync('git', ['worktree', 'add', '--', worktreePath, branchName], {
          cwd: workingRepoRoot,
        });
      } else {
        throw new Error(`Failed to provision git worktree: ${e.message}`);
      }
    }

    return {
      worktreePath,
      branch: branchName,
      isShadowRepo: isShadow,
    };
  }

  /**
   * Generates a unified git diff of changes made within the worktree relative to base branch.
   */
  public async generateDiff(worktreePath: string, baseBranch: string = 'HEAD'): Promise<string> {
    const safeBaseBranch = this.assertSafeGitRef(baseBranch, 'baseBranch');
    try {
      // Register untracked files with intent-to-add so new files are recognized in diff
      try {
        await execFileAsync('git', ['add', '-N', '.'], { cwd: worktreePath });
      } catch (err) { console.debug("[worktree_manager] Suppressed exception in catch block:", err); }

      let resolvedBranch = safeBaseBranch;
      try {
        await execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', resolvedBranch], { cwd: worktreePath });
      } catch {
        resolvedBranch = 'HEAD';
      }

      let { stdout } = await execFileAsync('git', ['diff', resolvedBranch, '--'], {
        cwd: worktreePath,
      });

      // Check status to ensure untracked files are represented
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: worktreePath,
      }).catch(() => ({ stdout: '' }));

      if (statusOut.includes('??') || (!stdout.trim() && statusOut.trim())) {
        try {
          await execFileAsync('git', ['add', '-A'], { cwd: worktreePath });
          const diffRes = await execFileAsync('git', ['diff', resolvedBranch, '--'], {
            cwd: worktreePath,
          });
          if (diffRes.stdout.trim()) {
            stdout = diffRes.stdout;
          } else {
            const cachedDiff = await execFileAsync('git', ['diff', '--cached', resolvedBranch, '--'], {
              cwd: worktreePath,
            });
            stdout = cachedDiff.stdout;
          }
        } catch (err) { console.debug("[worktree_manager] Suppressed exception in catch block:", err); }
      }

      return stdout;
    } catch (e: any) {
      throw new Error(`Failed to generate git diff in worktree: ${e.message}`);
    }
  }

  /**
   * Commits all modifications in the worktree.
   */
  public async commitWorktreeChanges(worktreePath: string, message: string): Promise<string> {
    try {
      await execFileAsync('git', ['add', '-A'], { cwd: worktreePath });
      await execFileAsync('git', ['commit', '-m', message], { cwd: worktreePath });
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath });
      return stdout.trim();
    } catch (e: any) {
      // If nothing to commit
      if (e.message && e.message.includes('nothing to commit')) {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath });
        return stdout.trim();
      }
      throw new Error(`Failed to commit changes in worktree: ${e.message}`);
    }
  }

  /**
   * Prepare the merge using immutable commits, then fast-forward the checked-out branch.
   */
  public async verifyAndMerge(
    worktreePath: string,
    branchName: string,
    baseBranch?: string,
    project?: { defaultBranch?: string; settings?: { defaultBranch?: string } }
  ): Promise<MergeResult> {
    const safeBranchName = this.assertSafeGitRef(branchName, 'branchName');
    return WorktreeManager.mergeMutex.runExclusive(async () => {
      try {
        this.assertManagedWorktreePath(worktreePath);
        const isGit = await this.checkIsGitRepo(this.projectRoot);
        const repoRoot = isGit ? this.projectRoot : path.join(this.projectRoot, '.kin', '.git_shadow');
        const runGit = (args: string[]) => execFileAsync(
          'git',
          isGit ? args : [`--work-tree=${this.projectRoot}`, ...args],
          { cwd: repoRoot }
        );

        const { stdout: currentBranch } = await runGit(['symbolic-ref', '--short', 'HEAD']);
        const targetBase = this.assertSafeGitRef(
          project?.defaultBranch || project?.settings?.defaultBranch || baseBranch || currentBranch.trim(),
          'baseBranch'
        );
        if (currentBranch.trim() !== targetBase || targetBase === safeBranchName) {
          throw new Error(`Check out the destination branch '${targetBase}' before integrating changes.`);
        }

        const { stdout: status } = await runGit(['status', '--porcelain', '--untracked-files=no']);
        if (status.trim()) {
          throw new Error('The destination has tracked changes. Commit or set aside those changes before integrating.');
        }

        const targetRef = `refs/heads/${targetBase}`;
        const featureRef = `refs/heads/${safeBranchName}`;
        const { stdout: base } = await runGit(['rev-parse', '--verify', '--end-of-options', targetRef]);
        const { stdout: feature } = await runGit(['rev-parse', '--verify', '--end-of-options', featureRef]);
        const headSha = base.trim();
        const branchSha = feature.trim();
        const { stdout: worktreeBranch } = await execFileAsync(
          'git', ['symbolic-ref', 'HEAD'], { cwd: worktreePath }
        );
        if (worktreeBranch.trim() !== featureRef) {
          throw new Error('The source worktree is no longer on the expected feature branch.');
        }

        let tree: string;
        try {
          ({ stdout: tree } = await runGit(['merge-tree', '--write-tree', '--end-of-options', headSha, branchSha]));
        } catch (err: any) {
          if (err.code === 1) throw new Error(`Merge conflict detected between ${safeBranchName} and ${targetBase}`);
          throw err;
        }
        const { stdout: commit } = await runGit([
          'commit-tree', tree.trim(), '-p', headSha, '-p', branchSha,
          '-m', `Merge ${safeBranchName} into ${targetBase}`,
        ]);
        const finalCommit = commit.trim();

        const { stdout: latestTip } = await runGit(['rev-parse', '--verify', '--end-of-options', targetRef]);
        const { stdout: latestBranch } = await runGit(['symbolic-ref', 'HEAD']);
        if (latestTip.trim() !== headSha || latestBranch.trim() !== targetRef) {
          throw new Error('The destination changed while preparing the merge. Review and retry integration.');
        }

        // Let Git update the checkout and its ref together. It rejects conflicting edits
        // and a destination that advanced beyond the parents of the prepared merge.
        await runGit(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--', finalCommit]);
        try {
          await execFileAsync('git', ['worktree', 'remove', '--', worktreePath], { cwd: repoRoot });
          await runGit(['update-ref', '-d', featureRef, branchSha]);
        } catch (err) {
          console.warn('[KIN WORKTREE] Merge completed. The source worktree or branch still needs cleanup:', err);
        }

        return { success: true, cleanMerge: true, commitSha: finalCommit };
      } catch (err) {
        return { success: false, cleanMerge: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  /**
   * Google Research Harness² Propose-Probe-Compose:
   * Provisions an ephemeral probe worktree, executes an isolated candidate action,
   * captures result/error, and safely prunes the worktree afterwards without leaking changes.
   */
  public async probeWorktree<T>(
    runId: string,
    candidateFn: (worktreePath: string) => Promise<T>
  ): Promise<{ success: boolean; result?: T; output?: T; error?: string }> {
    const probeSlug = `probe-${Date.now().toString(36)}`;
    let worktreePath = '';
    try {
      const provision = await this.provisionWorktree(runId, probeSlug);
      worktreePath = provision.worktreePath;
      const result = await candidateFn(worktreePath);
      return { success: true, result, output: result };
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    } finally {
      if (worktreePath) {
        try {
          await this.removeWorktree(worktreePath);
          await this.deleteBranch(`feat/kin-${runId}-${probeSlug}`);
        } catch (err) { console.debug("[worktree_manager] Suppressed exception in catch block:", err); }
      }
    }
  }

  /**
   * Safely deletes a git branch.
   */
  public async deleteBranch(branchName: string): Promise<void> {
    const safeBranchName = this.assertSafeGitRef(branchName, 'branchName');
    const isGit = await this.checkIsGitRepo(this.projectRoot);
    const repoRoot = isGit ? this.projectRoot : path.join(this.projectRoot, '.kin', '.git_shadow');
    try {
      await execFileAsync('git', ['branch', '-D', '--', safeBranchName], { cwd: repoRoot });
    } catch (err) { console.debug("[worktree_manager] Suppressed exception in catch block:", err); }
  }

  /**
   * Post-merge prune: safely removes the worktree and prunes git metadata.
   */
  public async removeWorktree(worktreePath: string): Promise<void> {
    this.assertManagedWorktreePath(worktreePath);
    const isGit = await this.checkIsGitRepo(this.projectRoot);
    const repoRoot = isGit ? this.projectRoot : path.join(this.projectRoot, '.kin', '.git_shadow');
    if (fs.existsSync(worktreePath)) {
      await execFileAsync('git', ['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoRoot });
    }
    await execFileAsync('git', ['worktree', 'prune'], { cwd: repoRoot });
  }

  private async checkIsGitRepo(dir: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
      return isSameFsPath(fs.realpathSync.native(stdout.trim()), fs.realpathSync.native(dir));
    } catch {
      return false;
    }
  }

  private copyProjectAssets(sourceDir: string, targetDir: string): void {
    if (!fs.existsSync(sourceDir)) return;
    const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (
        entry.name === '.kin' ||
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        lower === '.env' ||
        lower.startsWith('.env.') ||
        lower === 'vault.key' ||
        lower.startsWith('vault.key.') ||
        lower === 'ipc_auth.token' ||
        lower.endsWith('.pem') ||
        lower.endsWith('.key') ||
        lower.endsWith('.sqlite') ||
        lower.endsWith('.sqlite-wal') ||
        lower.endsWith('.pending_restore') ||
        lower.endsWith('.sqlite-shm')
      ) {
        continue;
      }
      const srcPath = path.join(sourceDir, entry.name);
      const dstPath = path.join(targetDir, entry.name);
      try {
        if (entry.isDirectory()) {
          fs.mkdirSync(dstPath, { recursive: true });
          this.copyProjectAssets(srcPath, dstPath);
        } else if (entry.isFile()) {
          fs.copyFileSync(srcPath, dstPath);
        }
      } catch (err) { console.debug("[worktree_manager] Suppressed exception in catch block:", err); }
    }
  }

  private async ensureShadowGitRepo(dir: string): Promise<string> {
    const shadowDir = path.join(dir, '.kin', '.git_shadow');
    if (!fs.existsSync(shadowDir)) {
      fs.mkdirSync(shadowDir, { recursive: true });
      await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: shadowDir });
      await execFileAsync('git', ['config', 'user.name', 'KIN Shadow'], { cwd: shadowDir });
      await execFileAsync('git', ['config', 'user.email', 'kin-shadow@local'], { cwd: shadowDir });
      this.copyProjectAssets(dir, shadowDir);
      await execFileAsync('git', ['add', '-A'], { cwd: shadowDir });
      await execFileAsync('git', ['commit', '--allow-empty', '-m', 'Initial shadow commit with project assets'], { cwd: shadowDir });
    }
    return shadowDir;
  }

  public static async getHeadSha(worktreeDir: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path.resolve(worktreeDir) });
      const sha = stdout.trim();
      return sha || undefined;
    } catch {
      return undefined;
    }
  }

  public async captureTurnCommit(worktreeDir: string, message: string): Promise<string | undefined> {
    const cwd = path.resolve(worktreeDir);
    if (!(await this.checkIsGitRepo(cwd))) return undefined;
    try {
      const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd });
      if (status.trim().length > 0) {
        await execFileAsync('git', ['add', '-A'], { cwd });
        await execFileAsync('git', ['commit', '-m', message], { cwd });
      }
      return await WorktreeManager.getHeadSha(cwd);
    } catch {
      return await WorktreeManager.getHeadSha(cwd);
    }
  }

  private getRedoStackPath(worktreeDir: string): string {
    const resolved = path.resolve(worktreeDir);
    const dotGitPath = path.join(resolved, '.git');
    try {
      if (fs.existsSync(dotGitPath)) {
        const stat = fs.statSync(dotGitPath);
        if (stat.isDirectory()) {
          return path.join(dotGitPath, 'kin-redo-stack.json');
        }
        if (stat.isFile()) {
          const content = fs.readFileSync(dotGitPath, 'utf-8');
          const match = content.match(/^gitdir:\s*(.+)$/im);
          if (match) {
            const gitDir = path.resolve(resolved, match[1].trim());
            if (fs.existsSync(gitDir) && fs.statSync(gitDir).isDirectory()) {
              return path.join(gitDir, 'kin-redo-stack.json');
            }
          }
        }
      }
    } catch {}
    return path.join(resolved, '.kin-redo-stack.json');
  }

  private readRedoStack(redoPath: string, currentSha: string): string[] {
    try {
      const stack: unknown = JSON.parse(fs.readFileSync(redoPath, 'utf-8'));
      if (!Array.isArray(stack) || !stack.every(sha => typeof sha === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha))) {
        throw new Error('KIN redo history contains an invalid commit ID.');
      }
      while (stack.at(-1) === currentSha) stack.pop();
      return stack;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private writeRedoStack(redoPath: string, stack: string[]): void {
    const temporary = `${redoPath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(stack), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, redoPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private async assertHistoryMoveAllowed(cwd: string, expectedHead: string): Promise<void> {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '--untracked-files=no'], { cwd });
    if (stdout.trim()) throw new Error('Commit or stash staged and unstaged changes before changing turn history.');
    if (await WorktreeManager.getHeadSha(cwd) !== expectedHead) throw new Error('HEAD changed before the history move. Retry from the current commit.');
  }

  public async undoLastTurn(worktreeDir: string): Promise<{ success: boolean; previousSha?: string; currentSha?: string; error?: string }> {
    return WorktreeManager.mergeMutex.runExclusive(async () => {
      const cwd = path.resolve(worktreeDir);
      if (!(await this.checkIsGitRepo(cwd))) {
        return { success: false, error: 'Workspace is not a git repository or worktree.' };
      }
      try {
        const currentSha = await WorktreeManager.getHeadSha(cwd);
        if (!currentSha) return { success: false, error: 'Unable to resolve HEAD commit.' };
        await this.assertHistoryMoveAllowed(cwd, currentSha);
        const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `${currentSha}^`], { cwd });
        const parentSha = stdout.trim();
        const redoPath = this.getRedoStackPath(cwd);
        const stack = this.readRedoStack(redoPath, currentSha);
        this.writeRedoStack(redoPath, [...stack, currentSha].slice(-20));
        try {
          await execFileAsync('git', ['reset', '--keep', parentSha], { cwd });
        } catch (error) {
          this.writeRedoStack(redoPath, stack);
          throw error;
        }
        return { success: true, previousSha: currentSha, currentSha: parentSha };
      } catch (err: any) {
        return { success: false, error: err?.message || 'Git undo failed' };
      }
    });
  }

  public async redoLastTurn(worktreeDir: string): Promise<{ success: boolean; currentSha?: string; error?: string }> {
    return WorktreeManager.mergeMutex.runExclusive(async () => {
      const cwd = path.resolve(worktreeDir);
      if (!(await this.checkIsGitRepo(cwd))) {
        return { success: false, error: 'Workspace is not a git repository or worktree.' };
      }
      try {
        const currentSha = await WorktreeManager.getHeadSha(cwd);
        if (!currentSha) return { success: false, error: 'Unable to resolve HEAD commit.' };
        const redoPath = this.getRedoStackPath(cwd);
        const stack = this.readRedoStack(redoPath, currentSha);
        const targetSha = stack.at(-1);
        if (!targetSha) return { success: false, error: 'Nothing to redo.' };
        const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `${targetSha}^`], { cwd });
        if (stdout.trim() !== currentSha) throw new Error('Redo no longer follows the current commit. The saved commit was left available.');
        await this.assertHistoryMoveAllowed(cwd, currentSha);
        await execFileAsync('git', ['reset', '--keep', targetSha], { cwd });
        this.writeRedoStack(redoPath, stack.slice(0, -1));
        return { success: true, currentSha: targetSha };
      } catch (err: any) {
        return { success: false, error: err?.message || 'Git redo failed' };
      }
    });
  }

  public async forkWorktree(worktreeDir: string, branchSlug?: string): Promise<{ success: boolean; branch?: string; worktreePath?: string; baseSha?: string; error?: string }> {
    const cwd = path.resolve(worktreeDir);
    if (!(await this.checkIsGitRepo(cwd))) {
      return { success: false, error: 'Workspace is not a git repository or worktree.' };
    }
    try {
      const baseSha = await WorktreeManager.getHeadSha(cwd);
      let cleanSlug = (branchSlug || `fork-${Date.now()}`)
        .replace(/[^a-zA-Z0-9_-]/g, '-')
        .replace(/^-+/, '')
        .toLowerCase();
      if (!cleanSlug) cleanSlug = `fork-${Date.now()}`;
      let branch = `fork/${cleanSlug}`;
      try {
        await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd });
        cleanSlug = `${cleanSlug}-${Date.now()}`;
        branch = `fork/${cleanSlug}`;
      } catch {
        // Branch does not exist yet
      }
      const safeBranch = this.assertSafeGitRef(branch, 'branch');
      const forkPath = path.join(this.worktreesDir, `fork-${cleanSlug}`);
      if (fs.existsSync(forkPath)) {
        await this.removeWorktree(forkPath);
      }
      await execFileAsync('git', ['worktree', 'add', '-b', safeBranch, '--', forkPath, baseSha || 'HEAD'], { cwd });
      return { success: true, branch: safeBranch, worktreePath: forkPath, baseSha };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Git fork failed' };
    }
  }
}
