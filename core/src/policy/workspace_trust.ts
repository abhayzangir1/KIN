import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface WorkspaceTrustRecord {
  repoRoot: string;
  configHash: string;
  trustedAt: number;
  trustedBy: string;
  files: string[];
}

export interface WorkspaceTrustStatus {
  repoRoot: string;
  trusted: boolean;
  hasConfigs: boolean;
  configHash: string;
  files: string[];
  trustedAt?: number;
  trustedBy?: string;
  reason?: string;
}

const STATIC_TRUST_CANDIDATES = [
  '.kin/hooks.json',
  '.kin/mcp.json',
  '.kin/mcp_servers.json',
  'mcp.json',
  '.kin-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  'KIN.md',
  'AGENTS.md',
  'CLAUDE.md',
];

const EXECUTABLE_SKILL_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.cjs', '.md', '.json']);
const RULE_EXTENSIONS = new Set(['.md']);

/**
 * Manages SHA-256 Workspace Trust verification for repository-local executable configs
 * (.kin/hooks.json, .kin/mcp.json, .kin/skills/*, .kin/rules/*.md, KIN.md, AGENTS.md, CLAUDE.md, .kin-plugin/plugin.json).
 * Quarantines repo-local configs until explicitly trusted by the operator, and
 * automatically re-quarantines if any tracked config file changes.
 */
export class WorkspaceTrustManager {
  private static instance: WorkspaceTrustManager;
  private storePath: string;
  private enforceInTests = false;

  private constructor(storePath?: string) {
    const baseDir = storePath
      ? path.dirname(storePath)
      : (process.env.KIN_DATA_DIR || path.join(os.homedir(), '.kin'));
    this.storePath = storePath || path.join(baseDir, 'trusted_workspaces.json');
  }

  public static getInstance(): WorkspaceTrustManager {
    if (!WorkspaceTrustManager.instance) {
      WorkspaceTrustManager.instance = new WorkspaceTrustManager();
    }
    return WorkspaceTrustManager.instance;
  }

  /** Allows tests to override the trust store path for isolated verification. */
  public setStorePath(storePath: string): void {
    this.storePath = path.resolve(storePath);
  }

  /** Enables strict quarantine enforcement during Vitest runs for security tests. */
  public setEnforceInTests(enforce: boolean): void {
    this.enforceInTests = enforce;
  }

  private normalizeRepoRoot(repoRoot: string): string {
    const resolved = path.resolve(repoRoot);
    let canonical = resolved;
    try {
      if (fs.existsSync(resolved)) {
        canonical = fs.realpathSync(resolved);
      }
    } catch {
      canonical = resolved;
    }
    if (process.platform === 'win32' && /^[A-Z]:/.test(canonical)) {
      canonical = canonical[0].toLowerCase() + canonical.slice(1);
    }
    return canonical;
  }

  private findRecord(
    records: Record<string, WorkspaceTrustRecord>,
    root: string
  ): WorkspaceTrustRecord | undefined {
    if (records[root]) return records[root];
    if (process.platform === 'win32') {
      const lower = root.toLowerCase();
      for (const [key, val] of Object.entries(records)) {
        if (key.toLowerCase() === lower) {
          return val;
        }
      }
    }
    return undefined;
  }

  private walkDirectoryFiles(root: string, subDir: string, extensions: Set<string>, found: string[]): void {
    const targetDir = path.join(root, subDir);
    if (!fs.existsSync(targetDir)) return;
    let dirStat: fs.Stats;
    try {
      dirStat = fs.statSync(targetDir);
    } catch {
      return;
    }
    if (!dirStat.isDirectory()) return;

    const visitedDirs = new Set<string>();
    const walk = (dir: string) => {
      let realDir = dir;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      const visitKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
      if (visitedDirs.has(visitKey)) return;
      visitedDirs.add(visitKey);

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        let st: fs.Stats;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (extensions.has(ext)) {
            found.push(path.relative(root, full).replace(/\\/g, '/'));
          }
        }
      }
    };
    walk(targetDir);
  }

  private collectRepoConfigFiles(repoRoot: string): string[] {
    const root = this.normalizeRepoRoot(repoRoot);
    const found: string[] = [];

    for (const rel of STATIC_TRUST_CANDIDATES) {
      const full = path.join(root, rel);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          found.push(rel.replace(/\\/g, '/'));
        }
      } catch {
        // Ignore broken symlink or inaccessible file
      }
    }

    this.walkDirectoryFiles(root, path.join('.kin', 'skills'), EXECUTABLE_SKILL_EXTENSIONS, found);
    this.walkDirectoryFiles(root, path.join('.kin', 'rules'), RULE_EXTENSIONS, found);

    return Array.from(new Set(found)).sort();
  }

  public computeConfigHash(repoRoot: string): { configHash: string; files: string[] } {
    const root = this.normalizeRepoRoot(repoRoot);
    const files = this.collectRepoConfigFiles(root);
    const hash = crypto.createHash('sha256');
    for (const rel of files) {
      const full = path.join(root, rel);
      hash.update(rel);
      hash.update('\0');
      try {
        hash.update(fs.readFileSync(full));
      } catch {
        hash.update('');
      }
      hash.update('\0');
    }
    return {
      configHash: hash.digest('hex'),
      files,
    };
  }

  private readStore(): Record<string, WorkspaceTrustRecord> {
    try {
      if (!fs.existsSync(this.storePath)) return {};
      const raw = fs.readFileSync(this.storePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeStore(records: Record<string, WorkspaceTrustRecord>): void {
    const dir = path.dirname(this.storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmp = `${this.storePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.storePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  public getTrustStatus(repoRoot: string): WorkspaceTrustStatus {
    const root = this.normalizeRepoRoot(repoRoot);
    const { configHash, files } = this.computeConfigHash(root);
    if (files.length === 0) {
      return {
        repoRoot: root,
        trusted: true,
        hasConfigs: false,
        configHash,
        files: [],
      };
    }

    const records = this.readStore();
    const record = this.findRecord(records, root);
    if (!record) {
      return {
        repoRoot: root,
        trusted: false,
        hasConfigs: true,
        configHash,
        files,
        reason: `Workspace '${root}' contains untrusted repository configs (${files.join(', ')}).`,
      };
    }

    if (record.configHash !== configHash) {
      return {
        repoRoot: root,
        trusted: false,
        hasConfigs: true,
        configHash,
        files,
        reason: `Workspace config hash changed since last approval (${record.configHash.slice(0, 12)} -> ${configHash.slice(0, 12)}). Re-approval required.`,
      };
    }

    return {
      repoRoot: root,
      trusted: true,
      hasConfigs: true,
      configHash,
      files,
      trustedAt: record.trustedAt,
      trustedBy: record.trustedBy,
    };
  }

  public isTrusted(repoRoot: string): boolean {
    if (process.env.VITEST === 'true' && !this.enforceInTests) {
      return true;
    }
    return this.getTrustStatus(repoRoot).trusted;
  }

  public trustWorkspace(repoRoot: string, trustedBy: string = 'operator'): WorkspaceTrustStatus {
    const root = this.normalizeRepoRoot(repoRoot);
    const { configHash, files } = this.computeConfigHash(root);
    const records = this.readStore();
    if (process.platform === 'win32') {
      const lower = root.toLowerCase();
      for (const key of Object.keys(records)) {
        if (key.toLowerCase() === lower && key !== root) {
          delete records[key];
        }
      }
    }
    records[root] = {
      repoRoot: root,
      configHash,
      trustedAt: Date.now(),
      trustedBy,
      files,
    };
    this.writeStore(records);
    return this.getTrustStatus(root);
  }

  public revokeTrust(repoRoot: string): WorkspaceTrustStatus {
    const root = this.normalizeRepoRoot(repoRoot);
    const records = this.readStore();
    delete records[root];
    if (process.platform === 'win32') {
      const lower = root.toLowerCase();
      for (const key of Object.keys(records)) {
        if (key.toLowerCase() === lower) {
          delete records[key];
        }
      }
    }
    this.writeStore(records);
    return this.getTrustStatus(root);
  }
}
