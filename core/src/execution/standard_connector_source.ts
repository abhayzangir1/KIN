export const STANDARD_CONNECTOR_FILE = 'kin_standard_connectors.js';
export const STANDARD_CONNECTOR_FLAG = '--kin-standard-mcp';

// This source provisions the unpackaged helper and is compiled into the SEA executable.
export const STANDARD_CONNECTOR_SOURCE = `#!/usr/bin/env node
// KIN STANDARD CONNECTORS MCP SERVER (Zero-dependency stdio server)
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
const { DatabaseSync, constants: sqliteConstants = {} } = sqlite;
const SQLITE_OK = sqliteConstants.SQLITE_OK ?? 0;
const SQLITE_DENY = sqliteConstants.SQLITE_DENY ?? 1;
const SQLITE_PRAGMA = sqliteConstants.SQLITE_PRAGMA ?? 19;
const SQLITE_ATTACH = sqliteConstants.SQLITE_ATTACH ?? 24;
const SQLITE_DETACH = sqliteConstants.SQLITE_DETACH ?? 25;
const SQLITE_FUNCTION = sqliteConstants.SQLITE_FUNCTION ?? 31;
const BLOCKED_SQLITE_PRAGMAS = new Set([
  'writable_schema',
  'temp_store_directory',
  'data_store_directory',
  'legacy_file_format',
  'trusted_schema',
  'fts3_tokenizer',
  'enable_load_extension',
]);

const TOOLS = [
  {
    name: 'get_system_info',
    description: 'Retrieves host environment details, CPU count, memory usage, and runtime environment.',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'calculate',
    description: 'Safely evaluates an arithmetic math expression (e.g. "(125 * 8) + 450 / 5", "Math.min(10, 20)", "2^8").',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'The mathematical expression to evaluate.' } },
      required: ['expression']
    }
  },
  {
    name: 'get_time',
    description: 'Returns the current timestamp in ISO format, local formatted string, and epoch milliseconds for a given timezone.',
    inputSchema: {
      type: 'object',
      properties: { timezone: { type: 'string', description: 'Optional IANA timezone (e.g., "UTC", "Asia/Kolkata", "America/New_York"). Defaults to local.' } }
    }
  },
  {
    name: 'query_sqlite',
    description: 'Executes a SQL query or statement on a SQLite database using the native Node.js SQLite engine.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'The SQL statement or query to execute. Queries returning rows and statements with parameters must be sent individually.' },
        dbPath: { type: 'string', description: 'Optional file path to SQLite DB file (supports "~"). Defaults to ":memory:".' },
        params: { type: 'array', description: 'Optional parameters array for prepared statement binding.' }
      },
      required: ['sql']
    }
  }
];

function resolvePath(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

const MATH_CONSTANTS = {
  PI: Math.PI,
  E: Math.E,
  'Math.PI': Math.PI,
  'Math.E': Math.E,
};

const MATH_FUNCTIONS = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  trunc: Math.trunc,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  pow: Math.pow,
  min: Math.min,
  max: Math.max,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  log: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  exp: Math.exp,
};

function tokenizeMath(expr) {
  if (typeof expr !== 'string' || expr.length === 0 || expr.length > 4096) {
    throw new Error('Invalid or oversized mathematical expression.');
  }
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      const rest = expr.slice(i);
      const m = rest.match(/^(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?/);
      if (!m) {
        throw new Error('Invalid numeric literal in mathematical expression.');
      }
      const num = Number(m[0]);
      if (!Number.isFinite(num)) {
        throw new Error('Numeric literal overflow in mathematical expression.');
      }
      tokens.push({ type: 'num', value: num });
      i += m[0].length;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const rest = expr.slice(i);
      const m = rest.match(/^[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)?/);
      if (!m) {
        throw new Error('Invalid identifier in mathematical expression.');
      }
      tokens.push({ type: 'ident', value: m[0] });
      i += m[0].length;
      continue;
    }
    if (ch === '*' && expr[i + 1] === '*') {
      tokens.push({ type: 'op', value: '^' });
      i += 2;
      continue;
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ type: ch === '(' || ch === ')' || ch === ',' ? ch : 'op', value: ch });
      i++;
      continue;
    }
    throw new Error('Invalid or unsafe characters in mathematical expression.');
  }
  return tokens;
}

function safeEvalMath(expr) {
  const tokens = tokenizeMath(expr);
  let pos = 0;
  const MAX_DEPTH = 64;

  function peek() {
    return tokens[pos];
  }
  function consume() {
    return tokens[pos++];
  }

  function parseExpr(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    let left = parseTerm(depth + 1);
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseTerm(depth + 1);
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    let left = parseUnary(depth + 1);
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value;
      const right = parseUnary(depth + 1);
      if (op === '*') left = left * right;
      else if (op === '/') left = left / right;
      else left = left % right;
    }
    return left;
  }

  function parseUnary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary(depth + 1);
      return op === '-' ? -val : val;
    }
    return parsePower(depth + 1);
  }

  function parsePower(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    const base = parsePrimary(depth + 1);
    if (peek()?.type === 'op' && peek().value === '^') {
      consume();
      const expVal = parseUnary(depth + 1);
      return Math.pow(base, expVal);
    }
    return base;
  }

  function parsePrimary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of mathematical expression.');
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === '(') {
      consume();
      const val = parseExpr(depth + 1);
      if (peek()?.type !== ')') throw new Error('Unmatched parenthesis in mathematical expression.');
      consume();
      return val;
    }
    if (tok.type === 'ident') {
      consume();
      const name = tok.value;
      if (peek()?.type === '(') {
        const fnKey = name.startsWith('Math.') ? name.slice(5) : name;
        const fn = Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, fnKey) ? MATH_FUNCTIONS[fnKey] : null;
        if (!fn) {
          throw new Error('Disallowed or unknown math function: ' + name);
        }
        consume(); // '('
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseExpr(depth + 1));
          while (peek()?.type === ',') {
            consume();
            args.push(parseExpr(depth + 1));
          }
        }
        if (peek()?.type !== ')') throw new Error('Expected closing parenthesis for function call.');
        consume();
        return fn(...args);
      }
      if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, name)) {
        return MATH_CONSTANTS[name];
      }
      throw new Error('Unknown identifier in mathematical expression: ' + name);
    }
    throw new Error('Unexpected token in mathematical expression.');
  }

  if (tokens.length === 0) {
    throw new Error('Empty mathematical expression.');
  }
  const result = parseExpr(0);
  if (pos !== tokens.length) {
    throw new Error('Unexpected trailing tokens in mathematical expression.');
  }
  if (!Number.isFinite(result)) {
    throw new Error('Mathematical expression evaluated to a non-finite number.');
  }
  return result;
}

function isPathInsideRoot(childPath, rootPath) {
  const normChild = process.platform === 'win32' ? path.resolve(childPath).toLowerCase() : path.resolve(childPath);
  const normRoot = process.platform === 'win32' ? path.resolve(rootPath).toLowerCase() : path.resolve(rootPath);
  if (normChild === normRoot) return true;
  const rel = path.relative(normRoot, normChild);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function isSensitiveDbTarget(relPosix, baseName) {
  const p = String(relPosix || '').replace(/\\\\/g, '/').toLowerCase();
  const base = String(baseName || path.posix.basename(p)).toLowerCase();
  if (
    base === 'kin_storage.sqlite' ||
    base === 'kin_storage.sqlite-wal' ||
    base === 'kin_storage.sqlite-shm' ||
    base.startsWith('kin_storage.sqlite') ||
    base.endsWith('.pending_restore') ||
    base === 'vault.key' ||
    base.startsWith('vault.key.') ||
    base === 'ipc_auth.token' ||
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.env') ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === 'id_ecdsa' ||
    base === 'id_dsa'
  ) {
    return true;
  }
  const segments = p.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.kin' || seg === '.git' || seg === '.ssh' || seg === '.aws') {
      return true;
    }
  }
  return false;
}

function resolveSafeDbPath(cwdRoot, rawDbPath) {
  const canonicalCwd = fs.existsSync(cwdRoot) ? fs.realpathSync(cwdRoot) : path.resolve(cwdRoot);
  const resolvedDb = path.resolve(canonicalCwd, resolvePath(rawDbPath));
  const lexicalRel = path.relative(canonicalCwd, resolvedDb).replace(/\\\\/g, '/');
  if (!isPathInsideRoot(resolvedDb, canonicalCwd) || isSensitiveDbTarget(lexicalRel, path.basename(resolvedDb))) {
    throw new Error('Access denied: query_sqlite dbPath must stay inside workspace and cannot target KIN internal databases or sensitive files.');
  }

  let existsOrSymlink = false;
  try {
    fs.lstatSync(resolvedDb);
    existsOrSymlink = true;
  } catch {
    existsOrSymlink = false;
  }

  if (existsOrSymlink) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(resolvedDb);
    } catch {
      throw new Error('Access denied: query_sqlite dbPath cannot target a dangling symlink.');
    }
    const realRel = path.relative(canonicalCwd, realTarget).replace(/\\\\/g, '/');
    if (!isPathInsideRoot(realTarget, canonicalCwd) || isSensitiveDbTarget(realRel, path.basename(realTarget))) {
      throw new Error('Access denied: query_sqlite symlink target escapes workspace or points to a sensitive file.');
    }
    return realTarget;
  }

  let ancestor = path.dirname(resolvedDb);
  while (ancestor && !fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync(ancestor);
    const ancRel = path.relative(canonicalCwd, realAncestor).replace(/\\\\/g, '/');
    if (!isPathInsideRoot(realAncestor, canonicalCwd) || isSensitiveDbTarget(ancRel, path.basename(realAncestor))) {
      throw new Error('Access denied: query_sqlite parent directory escapes workspace or points to a sensitive directory.');
    }
    const remainder = path.relative(ancestor, resolvedDb);
    return path.resolve(realAncestor, remainder);
  }
  return resolvedDb;
}

function hasSqlStatement(sql) {
  const trivia = /[ \\t\\r\\n\\f;]+|--[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)/gy;
  let offset = 0;
  while (offset < sql.length) {
    trivia.lastIndex = offset;
    if (!trivia.test(sql)) return true;
    offset = trivia.lastIndex;
  }
  return false;
}

function handleToolCall(name, args = {}) {
  switch (name) {
    case 'get_system_info': {
      const cpus = os.cpus();
      const info = {
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpuModel: cpus[0]?.model || 'Unknown',
        cpuCores: cpus.length,
        totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
        freeMemoryMB: Math.round(os.freemem() / 1024 / 1024),
        nodeVersion: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        pid: process.pid,
      };
      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    }
    case 'calculate': {
      const expr = args.expression;
      if (!expr || typeof expr !== 'string') {
        return { isError: true, content: [{ type: 'text', text: 'Missing required "expression" parameter.' }] };
      }
      try {
        const result = safeEvalMath(expr);
        return { content: [{ type: 'text', text: String(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: 'Calculation error: ' + err.message }] };
      }
    }
    case 'get_time': {
      const tz = args.timezone || undefined;
      const now = new Date();
      let formatted;
      let effectiveTz = tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        formatted = now.toLocaleString('en-US', { timeZone: tz, dateStyle: 'full', timeStyle: 'long' });
      } catch (err) {
        formatted = now.toLocaleString('en-US');
        effectiveTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      }
      const data = {
        iso: now.toISOString(),
        epochMs: now.getTime(),
        timezone: effectiveTz,
        formatted
      };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    case 'query_sqlite': {
      const sql = args.sql;
      const rawDbPath = String(args.dbPath || ':memory:').trim();
      const params = Array.isArray(args.params) ? args.params : (args.params !== undefined ? [args.params] : []);
      if (!sql || typeof sql !== 'string') {
        return { isError: true, content: [{ type: 'text', text: 'Missing required "sql" parameter.' }] };
      }
      if (sql.includes('\\0') || !hasSqlStatement(sql)) {
        return { isError: true, content: [{ type: 'text', text: 'SQL must contain a statement and cannot contain NUL characters.' }] };
      }
      let dbPath = ':memory:';
      if (rawDbPath !== ':memory:') {
        try {
          dbPath = resolveSafeDbPath(process.cwd(), rawDbPath);
        } catch (jailErr) {
          return { isError: true, content: [{ type: 'text', text: jailErr && jailErr.message ? jailErr.message : 'Access denied: query_sqlite dbPath must stay inside workspace and cannot target KIN internal databases.' }] };
        }
      }
      let db;
      try {
        db = new DatabaseSync(dbPath, { allowExtension: false, defensive: true });
        if (typeof db.setAuthorizer !== 'function') {
          return { isError: true, content: [{ type: 'text', text: 'SQLite authorizer is unavailable; refusing unrestricted query execution.' }] };
        }
        db.exec('PRAGMA trusted_schema = OFF');
        db.setAuthorizer((action, arg1, arg2) => {
          if (action === SQLITE_ATTACH || action === SQLITE_DETACH) {
            return SQLITE_DENY;
          }
          if (action === SQLITE_PRAGMA) {
            const pragmaName = String(arg1 || '').toLowerCase();
            if (BLOCKED_SQLITE_PRAGMAS.has(pragmaName)) {
              return SQLITE_DENY;
            }
          }
          if (action === SQLITE_FUNCTION) {
            const fnName = String(arg2 || '').toLowerCase();
            if (fnName === 'load_extension' || fnName === 'fts3_tokenizer') {
              return SQLITE_DENY;
            }
          }
          return SQLITE_OK;
        });
        const stmt = db.prepare(sql);
        const returnsRows = stmt.columns().length > 0;
        const isBatch = hasSqlStatement(sql.slice(stmt.sourceSQL.length));
        if (isBatch && (returnsRows || params.length > 0)) {
          throw new Error('Send one SQL statement at a time when returning rows or binding parameters.');
        }
        if (returnsRows) {
          const rows = stmt.all(...params);
          return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
        }
        if (isBatch) db.exec(sql);
        else stmt.run(...params);
        return { content: [{ type: 'text', text: 'Statement executed successfully.' }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: 'SQLite error: ' + err.message }] };
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }
    default:
      return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] };
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    const { id, method, params } = req;
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'kin-standard-connectors', version: '1.0.0' }
        }
      });
      return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
    if (method === 'tools/call') {
      const outcome = handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: outcome });
      return;
    }
    if (id !== undefined && id !== null) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  } catch (parseErr) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + (parseErr && parseErr.message ? parseErr.message : String(parseErr)) } });
  }
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
`;
