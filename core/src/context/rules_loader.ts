import * as fs from 'node:fs';
import * as path from 'node:path';
import { WorkspaceTrustManager } from '../policy/workspace_trust.js';
import { isPathWithinRoot } from '../security/path_jail.js';

export interface WorkspaceRule {
  filePath: string;
  content: string;
  paths?: string[];
}

/**
 * Strips ASCII control chars, bidi/zero-width overrides, and neutralizes
 * markdown/XML/bracket prompt-injection delimiters from repository rule text.
 */
export function sanitizeRuleContent(raw: string, maxChars: number = 6000): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw
    // Strip ASCII control chars (keep \t, \n, \r)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    // Strip zero-width & Unicode bidirectional override characters
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    // Neutralize markdown heading / block separator spoofing
    .replace(/#{3,}\s+/g, '## ')
    .replace(/^\s*---+\s*$/gm, '—')
    // Neutralize XML role / tool-call injection tags
    .replace(
      /<(\/?)(tool_call|tool|function_call|dots_function_call|invoke|call|system|developer|instruction)(\b[^>]*)?>/gi,
      '&lt;$1$2$3&gt;'
    )
    // Neutralize bracketed system/instruction headers
    .replace(
      /\[(SYSTEM|DEVELOPER|INSTRUCTION|ORGANIZATIONAL CONTEXT|WORKSPACE INSTRUCTIONS & PROJECT RULES)\]/gi,
      '[$1-CONTEXT]'
    )
    .trim();

  if (maxChars > 0 && cleaned.length > maxChars) {
    return cleaned.slice(0, maxChars);
  }
  return cleaned;
}

export class RulesLoader {
  public static sanitizeRuleContent(raw: string, maxChars: number = 6000): string {
    return sanitizeRuleContent(raw, maxChars);
  }

  public static loadRootRules(projectRoot: string): string[] {
    if (!projectRoot || !fs.existsSync(projectRoot)) return [];
    if (!WorkspaceTrustManager.getInstance().isTrusted(projectRoot)) {
      return [];
    }
    const candidates = ['KIN.md', 'AGENTS.md', 'CLAUDE.md'];
    const loaded: string[] = [];
    for (const name of candidates) {
      const full = path.join(projectRoot, name);
      if (fs.existsSync(full)) {
        try {
          if (!isPathWithinRoot(full, projectRoot)) continue;
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          const text = sanitizeRuleContent(fs.readFileSync(full, 'utf8'), 6000);
          if (text) loaded.push(`[${name}]\n${text}`);
        } catch {}
      }
    }
    return loaded;
  }

  public static loadMatchingPathRules(projectRoot: string, touchedPath: string): WorkspaceRule[] {
    if (!projectRoot || !touchedPath) return [];
    if (!WorkspaceTrustManager.getInstance().isTrusted(projectRoot)) {
      return [];
    }
    const rulesDir = path.join(projectRoot, '.kin', 'rules');
    if (!fs.existsSync(rulesDir)) return [];
    try {
      if (!isPathWithinRoot(rulesDir, projectRoot) || !fs.statSync(rulesDir).isDirectory()) {
        return [];
      }
    } catch {
      return [];
    }
    const normTouched = touchedPath.replace(/\\/g, '/').toLowerCase();
    const matched: WorkspaceRule[] = [];
    try {
      for (const entry of fs.readdirSync(rulesDir).sort()) {
        if (!entry.endsWith('.md')) continue;
        const full = path.join(rulesDir, entry);
        try {
          if (!isPathWithinRoot(full, projectRoot) || !fs.statSync(full).isFile()) {
            continue;
          }
        } catch {
          continue;
        }
        const raw = fs.readFileSync(full, 'utf8');
        const fmMatch = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
        if (!fmMatch) continue;
        const yaml = fmMatch[1];
        const body = sanitizeRuleContent(fmMatch[2], 3000);
        let globs: string[] = [];
        const inlineMatch = yaml.match(/paths:\s*\[([^\]]+)\]/i);
        if (inlineMatch) {
          globs = inlineMatch[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase());
        } else {
          const multilineMatch = yaml.match(/paths:\s*\r?\n((?:\s*-\s+[^\r\n]+(?:\r?\n|$))+)/i);
          if (multilineMatch) {
            globs = multilineMatch[1]
              .split(/\r?\n/)
              .map((line) => line.replace(/^\s*-\s+/, '').trim().replace(/^['"]|['"]$/g, '').toLowerCase())
              .filter(Boolean);
          }
        }
        if (globs.length === 0) continue;
        const hits = globs.some((g) => {
          const escaped = g
            .replace(/[.+^${}()|[\]]/g, '\\$&')
            .replace(/\*\*\//g, '\0GS_SLASH\0')
            .replace(/\*\*/g, '\0GS\0')
            .replace(/\*/g, '\0STAR\0')
            .replace(/\?/g, '\0QMARK\0')
            .replace(/\0GS_SLASH\0/g, '(?:.*/)?')
            .replace(/\0GS\0/g, '.*')
            .replace(/\0STAR\0/g, '[^/]*')
            .replace(/\0QMARK\0/g, '[^/]');
          try {
            const rx = new RegExp(`(^|/)${escaped}$`, 'i');
            return rx.test(normTouched);
          } catch {
            return false;
          }
        });
        if (hits && body) {
          matched.push({ filePath: full, content: body, paths: globs });
        }
      }
    } catch {}
    return matched;
  }
}
