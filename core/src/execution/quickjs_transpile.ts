// ============================================================================
// KIN QUICKJS TRANSPILER
// Pure-JS / Node built-in TypeScript-to-CommonJS transpiler for sandboxed
// QuickJS-WASM skills and custom tools (zero runtime devDependencies).
// ============================================================================

import * as nodeModule from 'node:module';

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'await',
  'yield',
  'else',
  'do',
  'new',
  'default',
]);

const EXPR_CONTINUATION_TOKENS = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '<<=',
  '>>=',
  '>>>=',
  '&=',
  '|=',
  '^=',
  '&&=',
  '||=',
  '??=',
  '(',
  '[',
  ',',
  '?',
  '${',
  '...',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<',
  '>',
  '<<',
  '>>',
  '>>>',
  '&&',
  '||',
  '??',
  '==',
  '===',
  '!=',
  '!==',
  '<=',
  '>=',
  'return',
  'throw',
  'yield',
  'await',
  'void',
  'typeof',
  'delete',
  'new',
  'in',
  'instanceof',
]);

const TYPE_CONTEXT_BRACE_PREV = new Set([
  ':',
  '|',
  '&',
  '<',
  '=>',
  'is',
  'asserts',
  ',',
  '(',
  'extends',
  '?',
]);
const FOR_OF_DECL_KEYWORDS = new Set(['var', 'let', 'const', 'using', 'await']);
const MULTILINE_UNARY_TYPE_OPERATORS = new Set([
  'keyof',
  'typeof',
  'readonly',
  'infer',
  'unique',
  'is',
  'asserts',
]);
const AS_DISALLOWED_PREV_TOKENS = new Set([
  'var',
  'let',
  'const',
  'using',
  'function',
  'class',
  'enum',
  'type',
  'interface',
  'import',
  'export',
  'default',
  'async',
  'await',
  'yield',
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'new',
  'in',
  'instanceof',
  'else',
  'do',
]);
const AS_TYPE_BRACE_PREV = new Set([
  'as',
  'satisfies',
  '|',
  '&',
  '<',
  '=>',
  'is',
  'asserts',
  ',',
  '(',
  '?',
  ':',
  'extends',
]);
const AS_NON_GENERIC_PREV = new Set([
  '}',
  ']',
  ')',
  '>',
  'num',
  'regex',
  "'",
  '"',
  '`',
  'number',
  'string',
  'boolean',
  'any',
  'unknown',
  'never',
  'void',
  'null',
  'undefined',
  'object',
  'bigint',
  'symbol',
  'true',
  'false',
  'this',
]);

function scanRegexLiteralEnd(src: string, idx: number): number {
  let j = idx + 1;
  let inCharClass = false;
  while (j < src.length) {
    const rc = src[j];
    if (rc === '\\') {
      if (j + 1 >= src.length || src[j + 1] === '\n' || src[j + 1] === '\r') {
        return idx;
      }
      j += 2;
      continue;
    }
    if (rc === '\n' || rc === '\r') {
      return idx;
    }
    if (inCharClass) {
      if (rc === ']') {
        inCharClass = false;
      }
      j++;
      continue;
    }
    if (rc === '[') {
      inCharClass = true;
      j++;
      continue;
    }
    if (rc === '/') {
      j++;
      while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return idx;
}

interface LexFrame {
  kind:
    | 'top'
    | 'paren-control'
    | 'paren-for'
    | 'paren-expr'
    | 'bracket'
    | 'brace-block'
    | 'brace-object'
    | 'brace-type-decl'
    | 'brace-type-expr'
    | 'brace-fn-expr'
    | 'brace-class-expr'
    | 'template-interp';
  pendingTernaries: number;
  pendingBodyExpr: 'fn' | 'class' | null;
  pendingBodyAngleDepth: number;
  typeAliasState: 'none' | 'head' | 'body';
  typeAliasAngleDepth: number;
  tsDeclKind: 'none' | 'import-type' | 'export-type' | 'declare' | 'interface-head';
  tsDeclAngleDepth: number;
  tsDeclSawFromOrEq: boolean;
  tsDeclSawModuleSpec: boolean;
  inAsTypeExpr: boolean;
  asAngleDepth: number;
  asTernaryBase: number;
  sawSemicolon: boolean;
}

export function computeRegexStartPositions(src: string, isExpression = false): Set<number> {
  const regexStarts = new Set<number>();
  if (!src.includes('/')) return regexStarts;

  const makeFrame = (
    kind: LexFrame['kind'],
    typeAliasState: LexFrame['typeAliasState'] = 'none'
  ): LexFrame => ({
    kind,
    pendingTernaries: 0,
    pendingBodyExpr: null,
    pendingBodyAngleDepth: 0,
    typeAliasState,
    typeAliasAngleDepth: 0,
    tsDeclKind: 'none',
    tsDeclAngleDepth: 0,
    tsDeclSawFromOrEq: false,
    tsDeclSawModuleSpec: false,
    inAsTypeExpr: false,
    asAngleDepth: 0,
    asTernaryBase: 0,
    sawSemicolon: false,
  });

  const frames: LexFrame[] = [makeFrame('top')];
  const topFrame = (): LexFrame => frames[frames.length - 1];

  let canStartRegex = true;
  let lastToken = '';
  let prevToken = '';
  let afterDot = false;
  let hasNewlineSinceLastToken = true;
  let lastColonWasTernary = false;

  const setToken = (tok: string): void => {
    prevToken = lastToken;
    lastToken = tok;
    afterDot = false;
    hasNewlineSinceLastToken = false;
  };

  const peekAfterNewline = (startPos: number): number => {
    let k = startPos;
    while (k < src.length) {
      const c = src[k];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        k++;
        continue;
      }
      if (c === '/' && src[k + 1] === '/') {
        k += 2;
        while (k < src.length && src[k] !== '\n' && src[k] !== '\r') k++;
        continue;
      }
      if (c === '/' && src[k + 1] === '*') {
        k += 2;
        while (k < src.length && !(src[k] === '*' && src[k + 1] === '/')) k++;
        k = Math.min(src.length, k + 2);
        continue;
      }
      return k;
    }
    return src.length;
  };

  const isTypeContToken = (tok: string): boolean =>
    tok === '=' ||
    tok === '|' ||
    tok === '&' ||
    tok === '=>' ||
    tok === '?' ||
    tok === ':' ||
    tok === 'extends' ||
    MULTILINE_UNARY_TYPE_OPERATORS.has(tok);

  const isAsTypeContToken = (tok: string): boolean =>
    isTypeContToken(tok) || tok === 'as' || tok === 'satisfies';

  const startsTypeContAfterNl = (nextIdx: number): boolean => {
    if (nextIdx >= src.length) return false;
    const c = src[nextIdx];
    if (c === '|' && src[nextIdx + 1] !== '|') return true;
    if (c === '&' && src[nextIdx + 1] !== '&') return true;
    if (
      c === '?' &&
      src[nextIdx + 1] !== '?' &&
      !(src[nextIdx + 1] === '.' && !/[0-9]/.test(src[nextIdx + 2] || ''))
    ) {
      return true;
    }
    if (c === ':' || (c === '=' && src[nextIdx + 1] === '>')) return true;
    if (/^extends(?![A-Za-z0-9_$])/.test(src.slice(nextIdx))) return true;
    return false;
  };

  const handleNewline = (nlNextPos: number): void => {
    const top = topFrame();
    if (top.inAsTypeExpr && top.asAngleDepth === 0) {
      const nextIdx = peekAfterNewline(nlNextPos);
      if (!isAsTypeContToken(lastToken) && !startsTypeContAfterNl(nextIdx)) {
        top.inAsTypeExpr = false;
      }
    }
    if (top.kind === 'top' || top.kind === 'brace-block' || top.kind === 'brace-fn-expr') {
      if (top.typeAliasState === 'body' && top.typeAliasAngleDepth === 0) {
        const nextIdx = peekAfterNewline(nlNextPos);
        if (!isTypeContToken(lastToken) && !startsTypeContAfterNl(nextIdx)) {
          top.typeAliasState = 'none';
          canStartRegex = true;
        }
      } else if (top.typeAliasState === 'head' && top.typeAliasAngleDepth === 0) {
        const nextIdx = peekAfterNewline(nlNextPos);
        if (!(src[nextIdx] === '=' && src[nextIdx + 1] !== '=' && src[nextIdx + 1] !== '>')) {
          top.typeAliasState = 'none';
        }
      }
      if ((top.tsDeclKind === 'import-type' || top.tsDeclKind === 'export-type') && top.tsDeclAngleDepth === 0) {
        const nextIdx = peekAfterNewline(nlNextPos);
        const nextSlice = src.slice(nextIdx);
        const nextCh = src[nextIdx] || '';
        const continuesImportExport = top.tsDeclSawModuleSpec
          ? lastToken === 'with' || lastToken === 'assert'
            ? nextCh === '{'
            : lastToken !== '}' && /^(?:with|assert)(?![A-Za-z0-9_$])/.test(nextSlice)
          : lastToken === 'type' ||
            lastToken === ',' ||
            lastToken === '*' ||
            lastToken === 'as' ||
            lastToken === 'from' ||
            lastToken === '=' ||
            nextCh === '{' ||
            nextCh === '*' ||
            nextCh === ',' ||
            nextCh === '=' ||
            /^(?:from|as)(?![A-Za-z0-9_$])/.test(nextSlice) ||
            (top.tsDeclSawFromOrEq && (nextCh === "'" || nextCh === '"'));
        if (!continuesImportExport) {
          top.tsDeclKind = 'none';
          top.tsDeclAngleDepth = 0;
          top.tsDeclSawFromOrEq = false;
          top.tsDeclSawModuleSpec = false;
          canStartRegex = true;
        }
      } else if (top.tsDeclKind === 'declare' && top.tsDeclAngleDepth === 0) {
        const nextIdx = peekAfterNewline(nlNextPos);
        const nextSlice = src.slice(nextIdx);
        const nextCh = src[nextIdx] || '';
        const continuesDeclare =
          isTypeContToken(lastToken) ||
          lastToken === ',' ||
          lastToken === '.' ||
          lastToken === 'implements' ||
          startsTypeContAfterNl(nextIdx) ||
          nextCh === ',' ||
          nextCh === '.' ||
          nextCh === '<' ||
          (nextCh === '=' && src[nextIdx + 1] !== '=') ||
          /^implements(?![A-Za-z0-9_$])/.test(nextSlice);
        if (!continuesDeclare) {
          top.tsDeclKind = 'none';
          top.tsDeclAngleDepth = 0;
          top.tsDeclSawFromOrEq = false;
          top.tsDeclSawModuleSpec = false;
          canStartRegex = true;
        }
      }
    }
  };

  const isExprPrefixForBody = (word: string): boolean => {
    const frameKind = topFrame().kind;
    if (
      frameKind === 'paren-expr' ||
      frameKind === 'paren-for' ||
      frameKind === 'bracket' ||
      frameKind === 'brace-object' ||
      frameKind === 'template-interp'
    ) {
      return true;
    }
    if (isExpression && frames.length === 1 && lastToken === '') {
      return true;
    }
    const effPrev =
      word === 'function' && lastToken === 'async' && !hasNewlineSinceLastToken ? prevToken : lastToken;
    if (EXPR_CONTINUATION_TOKENS.has(effPrev)) return true;
    if (effPrev === ':' && lastColonWasTernary) return true;
    return false;
  };

  const classifyOpenBrace = (): LexFrame['kind'] => {
    const top = topFrame();
    if (top.kind === 'brace-type-decl' || top.typeAliasState !== 'none' || top.tsDeclKind !== 'none') {
      if (top.tsDeclKind === 'interface-head' && top.tsDeclAngleDepth === 0) {
        top.tsDeclKind = 'none';
        top.tsDeclAngleDepth = 0;
      }
      return 'brace-type-decl';
    }
    if (top.kind === 'brace-type-expr') {
      return 'brace-type-expr';
    }
    if (top.inAsTypeExpr && AS_TYPE_BRACE_PREV.has(lastToken)) {
      return 'brace-type-expr';
    }
    if (
      top.pendingBodyExpr &&
      top.pendingBodyAngleDepth === 0 &&
      !TYPE_CONTEXT_BRACE_PREV.has(lastToken)
    ) {
      const kind: LexFrame['kind'] = top.pendingBodyExpr === 'fn' ? 'brace-fn-expr' : 'brace-class-expr';
      top.pendingBodyExpr = null;
      top.pendingBodyAngleDepth = 0;
      return kind;
    }
    if (isExpression && frames.length === 1 && lastToken === '') {
      return 'brace-object';
    }
    if (
      lastToken === '=>' ||
      lastToken === 'else' ||
      lastToken === 'try' ||
      lastToken === 'finally' ||
      lastToken === 'do' ||
      lastToken === '}' ||
      lastToken === ')'
    ) {
      return 'brace-block';
    }
    if (lastToken === ':') {
      return top.kind === 'brace-object' || lastColonWasTernary ? 'brace-object' : 'brace-block';
    }
    if (
      EXPR_CONTINUATION_TOKENS.has(lastToken) ||
      lastToken === 'default' ||
      (lastToken === 'of' && top.kind === 'paren-for' && !top.sawSemicolon)
    ) {
      return 'brace-object';
    }
    return 'brace-block';
  };

  const scanTemplateSegment = (startIdx: number): number => {
    let j = startIdx;
    while (j < src.length) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      if (src[j] === '`') {
        canStartRegex = false;
        setToken('`');
        lastColonWasTernary = false;
        return j + 1;
      }
      if (src[j] === '$' && src[j + 1] === '{') {
        frames.push(makeFrame('template-interp'));
        canStartRegex = true;
        setToken('${');
        lastColonWasTernary = false;
        return j + 2;
      }
      j++;
    }
    return src.length;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    if (ch === '\n' || ch === '\r') {
      hasNewlineSinceLastToken = true;
      if (ch === '\n') {
        handleNewline(i + 1);
      }
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      let j = i + 2;
      while (j < src.length && src[j] !== '\n' && src[j] !== '\r') j++;
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let j = i + 2;
      let sawNewline = false;
      while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) {
        if (src[j] === '\n' || src[j] === '\r') sawNewline = true;
        j++;
      }
      const nextPos = Math.min(src.length, j + 2);
      if (sawNewline) {
        hasNewlineSinceLastToken = true;
        handleNewline(nextPos);
      }
      i = nextPos;
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      const top = topFrame();
      if ((top.tsDeclKind === 'import-type' || top.tsDeclKind === 'export-type') && top.tsDeclAngleDepth === 0) {
        top.tsDeclSawModuleSpec = true;
      }
      canStartRegex = false;
      setToken(ch);
      lastColonWasTernary = false;
      i = j;
      continue;
    }

    // Template literals
    if (ch === '`') {
      i = scanTemplateSegment(i + 1);
      continue;
    }

    // Slash: regex literal vs division / division-assignment
    if (ch === '/') {
      if (canStartRegex) {
        const regexEnd = scanRegexLiteralEnd(src, i);
        if (regexEnd > i) {
          regexStarts.add(i);
          canStartRegex = false;
          setToken('regex');
          lastColonWasTernary = false;
          i = regexEnd;
          continue;
        }
      }
      const top = topFrame();
      if (top.inAsTypeExpr && top.asAngleDepth === 0) {
        top.inAsTypeExpr = false;
      }
      if (src[i + 1] === '=') {
        canStartRegex = true;
        setToken('/=');
        lastColonWasTernary = false;
        i += 2;
      } else {
        canStartRegex = true;
        setToken('/');
        lastColonWasTernary = false;
        i++;
      }
      continue;
    }

    // Spread / rest `...`
    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      canStartRegex = true;
      setToken('...');
      lastColonWasTernary = false;
      i += 3;
      continue;
    }

    // Numeric literals (including leading-dot decimals like `.5`)
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const numMatch = src
        .slice(i)
        .match(
          /^(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?n?|\.[0-9][0-9_]*(?:[eE][+-]?[0-9_]+)?n?)/
        );
      const len = numMatch ? numMatch[0].length : 1;
      canStartRegex = false;
      setToken('num');
      lastColonWasTernary = false;
      i += len;
      continue;
    }

    // Identifiers and keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      const wasAfterDot = afterDot;
      const tok = wasAfterDot ? '.' + word : word;

      if (!wasAfterDot) {
        const top = topFrame();
        if (top.kind === 'top' || top.kind === 'brace-block' || top.kind === 'brace-fn-expr') {
          if (
            word === 'type' &&
            !hasNewlineSinceLastToken &&
            (lastToken === 'import' || lastToken === 'export')
          ) {
            const afterTypePos = peekAfterNewline(j);
            const afterTypeSlice = src.slice(afterTypePos);
            if (lastToken === 'import') {
              if (
                src[afterTypePos] !== ',' &&
                !/^(?:from|as)(?![A-Za-z0-9_$])/.test(afterTypeSlice)
              ) {
                top.tsDeclKind = 'import-type';
                top.tsDeclAngleDepth = 0;
                top.tsDeclSawFromOrEq = false;
                top.tsDeclSawModuleSpec = false;
              }
            } else if (src[afterTypePos] === '{' || src[afterTypePos] === '*') {
              top.tsDeclKind = 'export-type';
              top.tsDeclAngleDepth = 0;
              top.tsDeclSawFromOrEq = false;
              top.tsDeclSawModuleSpec = false;
            }
          } else if (
            word === 'declare' &&
            (lastToken === '' ||
              lastToken === ';' ||
              lastToken === '{' ||
              (lastToken === '}' && canStartRegex) ||
              lastToken === 'export' ||
              (hasNewlineSinceLastToken && !EXPR_CONTINUATION_TOKENS.has(lastToken)))
          ) {
            let k = j;
            while (k < src.length) {
              if (src[k] === ' ' || src[k] === '\t') {
                k++;
                continue;
              }
              if (src[k] === '/' && src[k + 1] === '*') {
                let cEnd = k + 2;
                let hasNl = false;
                while (cEnd < src.length && !(src[cEnd] === '*' && src[cEnd + 1] === '/')) {
                  if (src[cEnd] === '\n' || src[cEnd] === '\r') hasNl = true;
                  cEnd++;
                }
                if (hasNl) {
                  k = src.length;
                  break;
                }
                k = Math.min(src.length, cEnd + 2);
                continue;
              }
              break;
            }
            if (
              /^(?:const|let|var|function|class|enum|interface|type|namespace|module|global|abstract|async)(?![A-Za-z0-9_$])/.test(
                src.slice(k)
              )
            ) {
              top.tsDeclKind = 'declare';
              top.tsDeclAngleDepth = 0;
              top.tsDeclSawFromOrEq = false;
              top.tsDeclSawModuleSpec = false;
            }
          } else if (
            word === 'interface' &&
            (lastToken === '' ||
              lastToken === ';' ||
              lastToken === '{' ||
              (lastToken === '}' && canStartRegex) ||
              lastToken === 'export' ||
              lastToken === 'default' ||
              lastToken === 'declare' ||
              (hasNewlineSinceLastToken && !EXPR_CONTINUATION_TOKENS.has(lastToken)))
          ) {
            const afterIfacePos = peekAfterNewline(j);
            if (/[A-Za-z_$]/.test(src[afterIfacePos] || '')) {
              top.tsDeclKind = 'interface-head';
              top.tsDeclAngleDepth = 0;
              top.tsDeclSawFromOrEq = false;
              top.tsDeclSawModuleSpec = false;
            }
          }
          if (
            word === 'from' &&
            (top.tsDeclKind === 'import-type' || top.tsDeclKind === 'export-type') &&
            top.tsDeclAngleDepth === 0
          ) {
            top.tsDeclSawFromOrEq = true;
          }
        }
        if (
          lastToken === 'type' &&
          !hasNewlineSinceLastToken &&
          prevToken !== 'import' &&
          (top.kind === 'top' || top.kind === 'brace-block' || top.kind === 'brace-fn-expr') &&
          word !== 'in' &&
          word !== 'instanceof' &&
          word !== 'as' &&
          word !== 'satisfies' &&
          word !== 'of'
        ) {
          top.typeAliasState = 'head';
          top.typeAliasAngleDepth = 0;
        }
        if (
          top.inAsTypeExpr &&
          top.asAngleDepth === 0 &&
          (word === 'in' || word === 'instanceof')
        ) {
          top.inAsTypeExpr = false;
        }
        if (
          (word === 'as' || word === 'satisfies') &&
          !canStartRegex &&
          !hasNewlineSinceLastToken &&
          !AS_DISALLOWED_PREV_TOKENS.has(lastToken)
        ) {
          top.inAsTypeExpr = true;
          top.asAngleDepth = 0;
          top.asTernaryBase = top.pendingTernaries;
        }
        const isForOfKw =
          word === 'of' &&
          top.kind === 'paren-for' &&
          !top.sawSemicolon &&
          (lastToken === ']' ||
            lastToken === '}' ||
            lastToken === ')' ||
            (lastToken.startsWith('.') && lastToken.length > 1) ||
            (lastToken !== '' && /^[A-Za-z_$]/.test(lastToken) && !FOR_OF_DECL_KEYWORDS.has(lastToken)));
        if ((word === 'function' || word === 'class') && isExprPrefixForBody(word)) {
          top.pendingBodyExpr = word === 'function' ? 'fn' : 'class';
          top.pendingBodyAngleDepth = 0;
        }
        canStartRegex = isForOfKw || REGEX_PREFIX_KEYWORDS.has(word);
      } else {
        canStartRegex = false;
      }

      setToken(tok);
      lastColonWasTernary = false;
      i = j;
      continue;
    }

    // Delimiters
    if (ch === '(') {
      let parenKind: LexFrame['kind'] = 'paren-expr';
      if (lastToken === 'if' || lastToken === 'while' || lastToken === 'with') {
        parenKind = 'paren-control';
      } else if (lastToken === 'for' || (lastToken === 'await' && prevToken === 'for')) {
        parenKind = 'paren-for';
      }
      const propagatedAliasState: LexFrame['typeAliasState'] =
        parenKind === 'paren-expr' && topFrame().typeAliasState === 'body' ? 'body' : 'none';
      frames.push(makeFrame(parenKind, propagatedAliasState));
      canStartRegex = true;
      setToken('(');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ')') {
      if (
        frames.length > 1 &&
        (topFrame().kind === 'paren-control' ||
          topFrame().kind === 'paren-for' ||
          topFrame().kind === 'paren-expr')
      ) {
        const closed = frames.pop()!;
        canStartRegex = closed.kind === 'paren-control' || closed.kind === 'paren-for';
      } else {
        canStartRegex = false;
      }
      setToken(')');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '[') {
      const propagatedAliasState: LexFrame['typeAliasState'] =
        topFrame().typeAliasState === 'body' ? 'body' : 'none';
      frames.push(makeFrame('bracket', propagatedAliasState));
      canStartRegex = true;
      setToken('[');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ']') {
      if (frames.length > 1 && topFrame().kind === 'bracket') {
        frames.pop();
      }
      canStartRegex = false;
      setToken(']');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '{') {
      const braceKind = classifyOpenBrace();
      frames.push(makeFrame(braceKind));
      canStartRegex = true;
      setToken('{');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '}') {
      if (topFrame().kind === 'template-interp') {
        frames.pop();
        i = scanTemplateSegment(i + 1);
        continue;
      }
      if (frames.length > 1) {
        const closed = frames.pop()!;
        if (
          closed.kind === 'brace-object' ||
          closed.kind === 'brace-type-expr' ||
          closed.kind === 'brace-fn-expr' ||
          closed.kind === 'brace-class-expr'
        ) {
          canStartRegex = false;
        } else {
          canStartRegex = true;
        }
      } else {
        canStartRegex = true;
      }
      setToken('}');
      lastColonWasTernary = false;
      i++;
      continue;
    }

    // Optional chaining `?.` (when not followed by a digit as in `x ? .5 : 1`)
    if (ch === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] || '')) {
      canStartRegex = false;
      setToken('?.');
      afterDot = true;
      lastColonWasTernary = false;
      i += 2;
      continue;
    }
    if (ch === '.') {
      canStartRegex = false;
      setToken('.');
      afterDot = true;
      lastColonWasTernary = false;
      i++;
      continue;
    }

    // Split closing '>' in nested type angle brackets (e.g. Array<Array<number>>, type Box<T>= ...)
    const curTop = topFrame();
    const inOpenTypeAngle =
      ch === '>' &&
      (curTop.asAngleDepth > 0 ||
        curTop.typeAliasAngleDepth > 0 ||
        curTop.tsDeclAngleDepth > 0 ||
        curTop.pendingBodyAngleDepth > 0);

    // Multi-character operators
    const four = inOpenTypeAngle ? '' : src.slice(i, i + 4);
    if (four === '>>>=') {
      if (curTop.inAsTypeExpr && curTop.asAngleDepth === 0) curTop.inAsTypeExpr = false;
      canStartRegex = true;
      setToken(four);
      lastColonWasTernary = false;
      i += 4;
      continue;
    }
    const three = inOpenTypeAngle ? '' : src.slice(i, i + 3);
    if (
      three === '===' ||
      three === '!==' ||
      three === '>>>' ||
      three === '**=' ||
      three === '<<=' ||
      three === '>>=' ||
      three === '&&=' ||
      three === '||=' ||
      three === '??='
    ) {
      if (curTop.inAsTypeExpr && curTop.asAngleDepth === 0) curTop.inAsTypeExpr = false;
      canStartRegex = true;
      setToken(three);
      lastColonWasTernary = false;
      i += 3;
      continue;
    }
    const two = inOpenTypeAngle ? '' : src.slice(i, i + 2);
    if (two === '++' || two === '--') {
      canStartRegex = false;
      setToken(two);
      lastColonWasTernary = false;
      i += 2;
      continue;
    }
    if (
      two === '=>' ||
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '**' ||
      two === '<<' ||
      two === '>>' ||
      two === '+=' ||
      two === '-=' ||
      two === '*=' ||
      two === '%=' ||
      two === '&=' ||
      two === '|=' ||
      two === '^='
    ) {
      if (two !== '=>' && curTop.inAsTypeExpr && curTop.asAngleDepth === 0) {
        curTop.inAsTypeExpr = false;
      }
      canStartRegex = true;
      setToken(two);
      lastColonWasTernary = false;
      i += 2;
      continue;
    }

    if (ch === '?') {
      let peek = i + 1;
      while (peek < src.length && (src[peek] === ' ' || src[peek] === '\t')) peek++;
      const nextNonWs = src[peek] || '';
      const isTsOptionalMod =
        nextNonWs === ':' || nextNonWs === ',' || nextNonWs === ')' || nextNonWs === ';';
      if (!isTsOptionalMod) {
        topFrame().pendingTernaries++;
      }
      canStartRegex = true;
      setToken('?');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ':') {
      const top = topFrame();
      if (top.pendingTernaries > 0) {
        top.pendingTernaries--;
        lastColonWasTernary = true;
      } else {
        lastColonWasTernary = false;
      }
      if (
        top.inAsTypeExpr &&
        top.asAngleDepth === 0 &&
        (top.pendingTernaries < top.asTernaryBase ||
          (top.pendingTernaries === 0 && !lastColonWasTernary))
      ) {
        top.inAsTypeExpr = false;
      }
      canStartRegex = true;
      setToken(':');
      i++;
      continue;
    }
    if (ch === ';') {
      const top = topFrame();
      top.pendingTernaries = 0;
      top.pendingBodyExpr = null;
      top.pendingBodyAngleDepth = 0;
      top.typeAliasState = 'none';
      top.typeAliasAngleDepth = 0;
      top.tsDeclKind = 'none';
      top.tsDeclAngleDepth = 0;
      top.tsDeclSawFromOrEq = false;
      top.tsDeclSawModuleSpec = false;
      top.inAsTypeExpr = false;
      top.asAngleDepth = 0;
      top.asTernaryBase = 0;
      top.sawSemicolon = true;
      canStartRegex = true;
      setToken(';');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ',') {
      const top = topFrame();
      if (top.inAsTypeExpr && top.asAngleDepth === 0) {
        top.inAsTypeExpr = false;
      }
      canStartRegex = true;
      setToken(',');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '!') {
      canStartRegex = !(!canStartRegex && !hasNewlineSinceLastToken);
      setToken('!');
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if ('=+-*%&|^~<>'.includes(ch)) {
      const top = topFrame();
      let nextCanStartRegex = true;

      if (ch === '<') {
        if (top.pendingBodyExpr !== null) {
          top.pendingBodyAngleDepth++;
        }
        if (top.typeAliasState !== 'none') {
          top.typeAliasAngleDepth++;
        }
        if (top.tsDeclKind !== 'none') {
          top.tsDeclAngleDepth++;
        }
        if (top.inAsTypeExpr) {
          if (!AS_NON_GENERIC_PREV.has(lastToken)) {
            top.asAngleDepth++;
          } else if (top.asAngleDepth === 0) {
            top.inAsTypeExpr = false;
          }
        }
      } else if (ch === '>') {
        if (top.pendingBodyExpr !== null && top.pendingBodyAngleDepth > 0) {
          top.pendingBodyAngleDepth--;
        }
        if (top.typeAliasState !== 'none' && top.typeAliasAngleDepth > 0) {
          top.typeAliasAngleDepth--;
        }
        if (top.tsDeclKind !== 'none' && top.tsDeclAngleDepth > 0) {
          top.tsDeclAngleDepth--;
        }
        if (top.inAsTypeExpr) {
          if (top.asAngleDepth > 0) {
            top.asAngleDepth--;
            nextCanStartRegex = false;
          } else {
            top.inAsTypeExpr = false;
          }
        }
      } else if (ch === '=') {
        if (top.typeAliasState === 'head' && top.typeAliasAngleDepth === 0) {
          top.typeAliasState = 'body';
        }
        if (top.tsDeclKind === 'import-type' && top.tsDeclAngleDepth === 0) {
          top.tsDeclSawFromOrEq = true;
        }
        if (top.inAsTypeExpr && top.asAngleDepth === 0) {
          top.inAsTypeExpr = false;
        }
      } else if (ch === '+' || ch === '-' || ch === '*' || ch === '%' || ch === '^') {
        if (top.inAsTypeExpr && top.asAngleDepth === 0) {
          top.inAsTypeExpr = false;
        }
      }

      canStartRegex = nextCanStartRegex;
      setToken(ch);
      lastColonWasTernary = false;
      i++;
      continue;
    }

    canStartRegex = false;
    setToken(ch);
    lastColonWasTernary = false;
    i++;
  }

  return regexStarts;
}

const EMPTY_REGEX_STARTS: ReadonlySet<number> = new Set();
const REGEX_CACHE_LIMIT = 8;
const regexStartsCache = new Map<string, Set<number>>();
const regexStartsExprCache = new Map<string, Set<number>>();

function getRegexStartPositions(src: string, isExpression = false): ReadonlySet<number> {
  if (!src.includes('/')) return EMPTY_REGEX_STARTS;
  const cache = isExpression ? regexStartsExprCache : regexStartsCache;
  const cached = cache.get(src);
  if (cached) return cached;
  const computed = computeRegexStartPositions(src, isExpression);
  if (cache.size >= REGEX_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(src, computed);
  return computed;
}

export function skipStringOrComment(
  src: string,
  idx: number,
  regexStarts?: ReadonlySet<number>
): number {
  const ch = src[idx];
  if (ch === '/' && src[idx + 1] === '/') {
    let j = idx + 2;
    while (j < src.length && src[j] !== '\n') j++;
    return j;
  }
  if (ch === '/' && src[idx + 1] === '*') {
    let j = idx + 2;
    while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) j++;
    return Math.min(src.length, j + 2);
  }
  if (ch === '/') {
    const starts = regexStarts ?? getRegexStartPositions(src);
    if (starts.has(idx)) {
      return scanRegexLiteralEnd(src, idx);
    }
    return idx;
  }
  if (ch === "'" || ch === '"') {
    let j = idx + 1;
    while (j < src.length) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      if (src[j] === ch) return j + 1;
      j++;
    }
    return src.length;
  }
  if (ch === '`') {
    const starts = regexStarts ?? (src.includes('/') ? getRegexStartPositions(src) : EMPTY_REGEX_STARTS);
    let j = idx + 1;
    while (j < src.length) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      if (src[j] === '`') return j + 1;
      if (src[j] === '$' && src[j + 1] === '{') {
        j += 2;
        let depth = 1;
        while (j < src.length && depth > 0) {
          const subEnd = skipStringOrComment(src, j, starts);
          if (subEnd > j) {
            j = subEnd;
            continue;
          }
          if (src[j] === '{') depth++;
          else if (src[j] === '}') depth--;
          j++;
        }
        continue;
      }
      j++;
    }
    return src.length;
  }
  return idx;
}

export function findMatchingPair(src: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const next = skipStringOrComment(src, i);
    if (next > i) {
      i = next;
      continue;
    }
    if (src[i] === openChar) depth++;
    else if (src[i] === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

export function findMatchingAngle(src: string, openIdx: number): number {
  if (src[openIdx] !== '<') return -1;
  let aD = 0;
  let bD = 0;
  let pD = 0;
  let brD = 0;
  let i = openIdx;
  while (i < src.length) {
    const next = skipStringOrComment(src, i);
    if (next > i) {
      i = next;
      continue;
    }
    const ch = src[i];
    if (ch === '{') bD++;
    else if (ch === '}') {
      if (bD > 0) bD--;
      else return -1;
    } else if (ch === '(') pD++;
    else if (ch === ')') {
      if (pD > 0) pD--;
      else return -1;
    } else if (ch === '[') brD++;
    else if (ch === ']') {
      if (brD > 0) brD--;
      else return -1;
    } else if (ch === '<' && bD === 0 && pD === 0 && brD === 0) {
      aD++;
    } else if (ch === '>' && bD === 0 && pD === 0 && brD === 0) {
      if (i > 0 && src[i - 1] === '=') {
        i++;
        continue;
      }
      aD--;
      if (aD === 0) return i;
    } else if (ch === ';' && bD === 0 && pD === 0 && brD === 0) {
      return -1;
    }
    i++;
  }
  return -1;
}

function isLikelyTypeArgList(inner: string): boolean {
  if (!inner.trim()) return false;
  // Binary boolean/comparison operators outside nested braces/strings strongly indicate an expression, not type args
  let bD = 0;
  let pD = 0;
  let brD = 0;
  for (let i = 0; i < inner.length; i++) {
    const next = skipStringOrComment(inner, i);
    if (next > i) {
      i = next - 1;
      continue;
    }
    const ch = inner[i];
    if (ch === '{') bD++;
    else if (ch === '}') bD = Math.max(0, bD - 1);
    else if (ch === '(') pD++;
    else if (ch === ')') pD = Math.max(0, pD - 1);
    else if (ch === '[') brD++;
    else if (ch === ']') brD = Math.max(0, brD - 1);
    else if (bD === 0 && pD === 0 && brD === 0) {
      const two = inner.slice(i, i + 2);
      if (
        two === '&&' ||
        two === '||' ||
        two === '==' ||
        two === '!=' ||
        two === '<=' ||
        two === '>=' ||
        two === '??' ||
        ch === '+' ||
        ch === '*' ||
        ch === '/' ||
        ch === '%' ||
        ch === '^'
      ) {
        return false;
      }
    }
  }
  return true;
}

const CONTROL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'function',
  'return',
  'throw',
  'typeof',
  'await',
  'yield',
  'case',
  'new',
  'delete',
  'void',
  'in',
  'of',
  'instanceof',
]);

const NON_POSTFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'yield',
  'await',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'case',
  'else',
  'do',
  'new',
  'export',
  'default',
  'debugger',
  'break',
  'continue',
  'var',
  'let',
  'const',
  'function',
  'class',
  'extends',
  'import',
  'from',
  'try',
  'catch',
  'finally',
  'if',
  'while',
  'for',
  'with',
  'switch',
]);

const NON_GENERIC_TYPE_KEYWORDS = new Set([
  'number',
  'string',
  'boolean',
  'any',
  'unknown',
  'never',
  'void',
  'null',
  'undefined',
  'object',
  'bigint',
  'symbol',
  'true',
  'false',
  'this',
]);

const CLASS_FIELD_CONT_PREV_TOKENS = new Set([
  '=', '?', ':', '+', '-', '*', '/', '%', '^', '&', '|', '<', '>',
  '&&', '||', '??', '=>', '...', ',', '.', '(', '[', '{', '!', '~',
  'typeof', 'void', 'delete', 'new', 'await', 'yield', 'in', 'instanceof',
]);

const FN_EXPR_PREV_TOKENS = new Set([
  '=', '(', '[', ',', '?', '=>', '...', '!', '~',
  '+', '-', '*', '/', '%', '^', '&', '|', '<', '>',
  '&&', '||', '??',
  'return', 'throw', 'yield', 'await', 'void', 'typeof', 'delete', 'new', 'in', 'of', 'instanceof',
]);

function updateBoundaryForSkipped(src: string, start: number, end: number, current: boolean): boolean {
  const ch = src[start];
  if (ch === "'" || ch === '"' || ch === '`') return false;
  if (ch === '/') {
    if (src[start + 1] === '*') {
      for (let k = start + 2; k < end; k++) {
        if (src[k] === '\n' || src[k] === '\r') return true;
      }
      return current;
    }
    if (src[start + 1] === '/') {
      return current;
    }
    // Regex literal ends an expression, not a statement boundary
    return false;
  }
  return current;
}

function transpileTemplateLiteral(src: string, startIdx: number): { text: string; endIdx: number } {
  let out = '`';
  let j = startIdx + 1;
  while (j < src.length) {
    if (src[j] === '\\') {
      out += src.slice(j, Math.min(src.length, j + 2));
      j += 2;
      continue;
    }
    if (src[j] === '`') {
      out += '`';
      return { text: out, endIdx: j + 1 };
    }
    if (src[j] === '$' && src[j + 1] === '{') {
      const exprStart = j + 2;
      let k = exprStart;
      let depth = 1;
      while (k < src.length && depth > 0) {
        const subEnd = skipStringOrComment(src, k);
        if (subEnd > k) {
          k = subEnd;
          continue;
        }
        if (src[k] === '{') depth++;
        else if (src[k] === '}') depth--;
        k++;
      }
      if (depth === 0) {
        const innerExpr = src.slice(exprStart, k - 1);
        out += '${' + stripTypeScriptFallback(innerExpr, { isExpression: true }) + '}';
        j = k;
      } else {
        out += src.slice(j);
        return { text: out, endIdx: src.length };
      }
      continue;
    }
    out += src[j];
    j++;
  }
  return { text: out, endIdx: src.length };
}

function parseEnumMemberKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c !== '\\') {
        out += c;
        continue;
      }
      i++;
      if (i >= inner.length) break;
      const esc = inner[i];
      if (esc === 'n') out += '\n';
      else if (esc === 'r') out += '\r';
      else if (esc === 't') out += '\t';
      else if (esc === 'b') out += '\b';
      else if (esc === 'f') out += '\f';
      else if (esc === 'v') out += '\v';
      else if (esc === '0' && !/[0-9]/.test(inner[i + 1] || '')) out += '\0';
      else if (esc === '\n') { /* line continuation */ }
      else if (esc === '\r') {
        if (inner[i + 1] === '\n') i++;
      } else if (esc === 'x') {
        const hex = inner.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else {
          out += 'x';
        }
      } else if (esc === 'u') {
        if (inner[i + 1] === '{') {
          const closeBrace = inner.indexOf('}', i + 2);
          const hex = closeBrace !== -1 ? inner.slice(i + 2, closeBrace) : '';
          if (closeBrace !== -1 && /^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              out += String.fromCodePoint(cp);
              i = closeBrace;
              continue;
            }
          }
          out += 'u';
        } else {
          const hex = inner.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            out += 'u';
          }
        }
      } else {
        out += esc;
      }
    }
    return out;
  }
  return trimmed;
}

function evalConstEnumNumberExpr(
  expr: string,
  enumName: string,
  knownMembers: ReadonlyMap<string, number>
): number | null {
  type Tok =
    | { kind: 'num'; val: number }
    | { kind: 'ident'; val: string }
    | { kind: 'op'; val: string };
  const tokens: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const c = expr[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '/' && (expr[i + 1] === '/' || expr[i + 1] === '*')) {
      const end = skipStringOrComment(expr, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(expr[i + 1] || ''))) {
      const rest = expr.slice(i);
      const m = rest.match(
        /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9_]+)(?:[eE][+-]?[0-9_]+)?)/
      );
      if (!m) return null;
      const rawNum = m[0].replace(/_/g, '');
      const val = Number(rawNum);
      if (!Number.isFinite(val)) return null;
      tokens.push({ kind: 'num', val });
      i += m[0].length;
      if (i < expr.length && /[A-Za-z_$]/.test(expr[i])) return null;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_$]/.test(expr[j])) j++;
      tokens.push({ kind: 'ident', val: expr.slice(i, j) });
      i = j;
      continue;
    }
    const three = expr.slice(i, i + 3);
    if (three === '>>>') {
      tokens.push({ kind: 'op', val: three });
      i += 3;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '<<' || two === '>>' || two === '**') {
      tokens.push({ kind: 'op', val: two });
      i += 2;
      continue;
    }
    if ('+-*/%&|^~().'.includes(c)) {
      tokens.push({ kind: 'op', val: c });
      i++;
      continue;
    }
    return null;
  }

  if (tokens.length === 0) return null;
  let pos = 0;

  const peek = () => tokens[pos];
  const consumeOp = (op: string): boolean => {
    const t = tokens[pos];
    if (t && t.kind === 'op' && t.val === op) {
      pos++;
      return true;
    }
    return false;
  };

  const parsePrimary = (): number | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === 'num') {
      pos++;
      return t.val;
    }
    if (t.kind === 'ident') {
      pos++;
      let memberKey = t.val;
      if (t.val === enumName && consumeOp('.')) {
        const nextTok = peek();
        if (!nextTok || nextTok.kind !== 'ident') return null;
        pos++;
        memberKey = nextTok.val;
      }
      const resolved = knownMembers.get(memberKey);
      return resolved !== undefined ? resolved : null;
    }
    if (consumeOp('(')) {
      const inner = parseBitOr();
      if (inner === null || !consumeOp(')')) return null;
      return inner;
    }
    return null;
  };

  const parseUnary = (): number | null => {
    if (consumeOp('+')) {
      const v = parseUnary();
      return v === null ? null : +v;
    }
    if (consumeOp('-')) {
      const v = parseUnary();
      return v === null ? null : -v;
    }
    if (consumeOp('~')) {
      const v = parseUnary();
      return v === null ? null : ~v;
    }
    return parseExponent();
  };

  const parseExponent = (): number | null => {
    const left = parsePrimary();
    if (left === null) return null;
    if (consumeOp('**')) {
      const right = parseUnary();
      if (right === null) return null;
      const res = left ** right;
      return Number.isFinite(res) ? res : null;
    }
    return left;
  };

  const parseMul = (): number | null => {
    let left = parseUnary();
    if (left === null) return null;
    while (pos < tokens.length) {
      if (consumeOp('*')) {
        const r = parseUnary();
        if (r === null) return null;
        left = left * r;
      } else if (consumeOp('/')) {
        const r = parseUnary();
        if (r === null || r === 0) return null;
        left = left / r;
      } else if (consumeOp('%')) {
        const r = parseUnary();
        if (r === null || r === 0) return null;
        left = left % r;
      } else {
        break;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const parseAdd = (): number | null => {
    let left = parseMul();
    if (left === null) return null;
    while (pos < tokens.length) {
      if (consumeOp('+')) {
        const r = parseMul();
        if (r === null) return null;
        left = left + r;
      } else if (consumeOp('-')) {
        const r = parseMul();
        if (r === null) return null;
        left = left - r;
      } else {
        break;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const parseShift = (): number | null => {
    let left = parseAdd();
    if (left === null) return null;
    while (pos < tokens.length) {
      if (consumeOp('<<')) {
        const r = parseAdd();
        if (r === null) return null;
        left = left << r;
      } else if (consumeOp('>>')) {
        const r = parseAdd();
        if (r === null) return null;
        left = left >> r;
      } else if (consumeOp('>>>')) {
        const r = parseAdd();
        if (r === null) return null;
        left = left >>> r;
      } else {
        break;
      }
    }
    return left;
  };

  const parseBitAnd = (): number | null => {
    let left = parseShift();
    if (left === null) return null;
    while (consumeOp('&')) {
      const r = parseShift();
      if (r === null) return null;
      left = left & r;
    }
    return left;
  };

  const parseBitXor = (): number | null => {
    let left = parseBitAnd();
    if (left === null) return null;
    while (consumeOp('^')) {
      const r = parseBitAnd();
      if (r === null) return null;
      left = left ^ r;
    }
    return left;
  };

  const parseBitOr = (): number | null => {
    let left = parseBitXor();
    if (left === null) return null;
    while (consumeOp('|')) {
      const r = parseBitXor();
      if (r === null) return null;
      left = left | r;
    }
    return left;
  };

  const result = parseBitOr();
  if (result === null || pos !== tokens.length || !Number.isFinite(result)) {
    return null;
  }
  return result;
}

const DECLARE_CONT_PREV_TOKENS = new Set([
  ':',
  '=',
  '|',
  '&',
  ',',
  '=>',
  'extends',
  'implements',
  'typeof',
  'keyof',
  'readonly',
  'infer',
  'unique',
  'is',
  'asserts',
  '.',
]);

export function stripTypeScriptFallback(code: string, options?: { isExpression?: boolean }): string {
  // Pass A: Remove top-level interface/type/declare/import-type declarations and lower enums
  let passA = '';
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  const isIdentChar = (c: string) => /[A-Za-z0-9_$]/.test(c);
  const src = code;
  const isExpr = Boolean(options?.isExpression);
  const srcRegexStarts = getRegexStartPositions(src, isExpr);
  let atPassAStmtBoundary = true;
  let lastPassACodeChar = '';
  const emitTypeDeclAsiSeparator = (): void => {
    if (lastPassACodeChar !== '' && lastPassACodeChar !== ';' && lastPassACodeChar !== '{') {
      passA += ';';
      lastPassACodeChar = ';';
    }
  };

  const skipWsCommentsPassA = (pos: number): number => {
    let k = pos;
    while (k < src.length) {
      const sEnd = skipStringOrComment(src, k, srcRegexStarts);
      if (sEnd > k && src[k] === '/' && (src[k + 1] === '/' || src[k + 1] === '*')) {
        k = sEnd;
        continue;
      }
      if (/\s/.test(src[k])) {
        k++;
        continue;
      }
      break;
    }
    return k;
  };

  while (i < src.length) {
    const next = skipStringOrComment(src, i, srcRegexStarts);
    if (next > i) {
      atPassAStmtBoundary = updateBoundaryForSkipped(src, i, next, atPassAStmtBoundary);
      if (!(src[i] === '/' && (src[i + 1] === '/' || src[i + 1] === '*'))) {
        lastPassACodeChar = src[i];
      }
      passA += src.slice(i, next);
      i = next;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atPassAStmtBoundary) {
      const rest = src.slice(i);
      const importTypeMatch = rest.match(/^import\s+type(?![A-Za-z0-9_$])/);
      if (importTypeMatch) {
        const afterType = skipWsCommentsPassA(i + importTypeMatch[0].length);
        const afterTypeSlice = src.slice(afterType);
        if (src[afterType] !== ',' && !/^(?:from|as)(?![A-Za-z0-9_$])/.test(afterTypeSlice)) {
          emitTypeDeclAsiSeparator();
          let j = afterType;
          let bD = 0;
          let pD = 0;
          let brD = 0;
          let sawModuleSpec = false;
          let sawFromOrEq = false;
          let lastTok = '';
          while (j < src.length) {
            const sub = skipStringOrComment(src, j, srcRegexStarts);
            if (sub > j) {
              if (src[j] === "'" || src[j] === '"') {
                if (bD === 0 && pD === 0 && brD === 0) {
                  sawModuleSpec = true;
                }
                lastTok = src[j];
                j = sub;
                continue;
              }
              if (
                bD === 0 &&
                pD === 0 &&
                brD === 0 &&
                src[j] === '/' &&
                src[j + 1] === '*' &&
                src.slice(j, sub).includes('\n')
              ) {
                const afterNl = skipWsCommentsPassA(sub);
                const afterNlSlice = src.slice(afterNl);
                const nextCh = src[afterNl] || '';
                const continues = sawModuleSpec
                  ? lastTok === 'with' || lastTok === 'assert'
                    ? nextCh === '{'
                    : lastTok !== '}' && /^(?:with|assert)(?![A-Za-z0-9_$])/.test(afterNlSlice)
                  : lastTok === ',' ||
                    lastTok === '*' ||
                    lastTok === 'as' ||
                    lastTok === 'from' ||
                    lastTok === '=' ||
                    lastTok === '' ||
                    nextCh === '{' ||
                    nextCh === '*' ||
                    nextCh === ',' ||
                    nextCh === '=' ||
                    /^(?:from|as)(?![A-Za-z0-9_$])/.test(afterNlSlice) ||
                    (sawFromOrEq && (nextCh === "'" || nextCh === '"'));
                if (!continues) {
                  j = sub;
                  break;
                }
              }
              j = sub;
              continue;
            }
            const c = src[j];
            if (bD === 0 && pD === 0 && brD === 0) {
              if (c === ';') {
                j++;
                break;
              }
              if (c === '\n' || c === '\r') {
                const afterNl = skipWsCommentsPassA(j + 1);
                const afterNlSlice = src.slice(afterNl);
                const nextCh = src[afterNl] || '';
                const continues = sawModuleSpec
                  ? lastTok === 'with' || lastTok === 'assert'
                    ? nextCh === '{'
                    : lastTok !== '}' && /^(?:with|assert)(?![A-Za-z0-9_$])/.test(afterNlSlice)
                  : lastTok === ',' ||
                    lastTok === '*' ||
                    lastTok === 'as' ||
                    lastTok === 'from' ||
                    lastTok === '=' ||
                    lastTok === '' ||
                    nextCh === '{' ||
                    nextCh === '*' ||
                    nextCh === ',' ||
                    nextCh === '=' ||
                    /^(?:from|as)(?![A-Za-z0-9_$])/.test(afterNlSlice) ||
                    (sawFromOrEq && (nextCh === "'" || nextCh === '"'));
                if (!continues) {
                  if (c === '\r' && src[j + 1] === '\n') j += 2;
                  else j++;
                  break;
                }
              }
            }
            if (c === '{') {
              bD++;
              lastTok = '{';
            } else if (c === '}') {
              if (bD > 0) bD--;
              lastTok = '}';
            } else if (c === '(') {
              pD++;
              lastTok = '(';
            } else if (c === ')') {
              if (pD > 0) pD--;
              lastTok = ')';
            } else if (c === '[') {
              brD++;
              lastTok = '[';
            } else if (c === ']') {
              if (brD > 0) brD--;
              lastTok = ']';
            } else if (/[A-Za-z_$]/.test(c)) {
              let wEnd = j + 1;
              while (wEnd < src.length && isIdentChar(src[wEnd])) wEnd++;
              const word = src.slice(j, wEnd);
              if (bD === 0 && pD === 0 && brD === 0 && word === 'from') sawFromOrEq = true;
              lastTok = word;
              j = wEnd;
              continue;
            } else if (c === '=') {
              if (bD === 0 && pD === 0 && brD === 0) sawFromOrEq = true;
              lastTok = '=';
            } else if (!/\s/.test(c)) {
              lastTok = c;
            }
            j++;
          }
          atPassAStmtBoundary = true;
          i = j;
          continue;
        }
      }

      const declareMatch = rest.match(
        /^(?:export\s+)?declare\s+(?=(?:const|let|var|function|class|enum|interface|type|namespace|module|global|abstract|async)\b)/
      );
      if (declareMatch) {
        emitTypeDeclAsiSeparator();
        let j = i + declareMatch[0].length;
        const isBlockDeclared = /^(?:(?:abstract\s+)?class|interface|namespace|module|global|(?:const\s+)?enum)(?![A-Za-z0-9_$])/.test(
          src.slice(j)
        );
        const shouldContinueDeclareNewline = (afterNl: number, prevTok: string): boolean => {
          if (DECLARE_CONT_PREV_TOKENS.has(prevTok)) return true;
          const afterNlSlice = src.slice(afterNl);
          const nextCh = src[afterNl] || '';
          if (nextCh === '|' && src[afterNl + 1] !== '|') return true;
          if (nextCh === '&' && src[afterNl + 1] !== '&') return true;
          if (nextCh === '.' && src[afterNl + 1] !== '.') return true;
          if (
            nextCh === '?' &&
            src[afterNl + 1] !== '?' &&
            !(src[afterNl + 1] === '.' && !/[0-9]/.test(src[afterNl + 2] || ''))
          ) {
            return true;
          }
          if (nextCh === ':' || nextCh === '<' || nextCh === ',') return true;
          if (nextCh === '=' && src[afterNl + 1] !== '=') return true;
          if (/^(?:extends|implements)(?![A-Za-z0-9_$])/.test(afterNlSlice)) return true;
          if (isBlockDeclared && nextCh === '{') return true;
          return false;
        };
        let pD = 0;
        let brD = 0;
        let aD = 0;
        let lastTok = '';
        while (j < src.length) {
          const sub = skipStringOrComment(src, j, srcRegexStarts);
          if (sub > j) {
            if (src[j] === '/' && src[j + 1] === '*') {
              if (pD === 0 && brD === 0 && aD === 0 && src.slice(j, sub).includes('\n')) {
                const afterNl = skipWsCommentsPassA(sub);
                if (!shouldContinueDeclareNewline(afterNl, lastTok)) {
                  j = sub;
                  break;
                }
              }
              j = sub;
              continue;
            }
            if (src[j] === '/' && src[j + 1] === '/') {
              j = sub;
              continue;
            }
            lastTok = src[j];
            j = sub;
            continue;
          }
          const c = src[j];
          if (c === '{') {
            const closeBrace = findMatchingPair(src, j, '{', '}');
            j = closeBrace !== -1 ? closeBrace + 1 : src.length;
            lastTok = '}';
            if (isBlockDeclared && pD === 0 && brD === 0 && aD === 0) {
              const semiMatch = src.slice(j).match(/^[ \t]*;/);
              if (semiMatch) j += semiMatch[0].length;
              break;
            }
            continue;
          }
          if (pD === 0 && brD === 0 && aD === 0) {
            if (c === ';') {
              j++;
              break;
            }
            if (c === '\n' || c === '\r') {
              const nlEnd = c === '\r' && src[j + 1] === '\n' ? j + 2 : j + 1;
              const afterNl = skipWsCommentsPassA(nlEnd);
              if (!shouldContinueDeclareNewline(afterNl, lastTok)) {
                j = nlEnd;
                break;
              }
              j = nlEnd;
              continue;
            }
          }
          if (c === '=' && src[j + 1] === '>') {
            lastTok = '=>';
            j += 2;
            continue;
          }
          if (c === '(') {
            pD++;
            lastTok = '(';
          } else if (c === ')') {
            if (pD > 0) pD--;
            lastTok = ')';
          } else if (c === '[') {
            brD++;
            lastTok = '[';
          } else if (c === ']') {
            if (brD > 0) brD--;
            lastTok = ']';
          } else if (c === '<') {
            aD++;
            lastTok = '<';
          } else if (c === '>') {
            if (aD > 0) aD--;
            lastTok = '>';
          } else if (/[A-Za-z_$]/.test(c)) {
            let wEnd = j + 1;
            while (wEnd < src.length && isIdentChar(src[wEnd])) wEnd++;
            lastTok = src.slice(j, wEnd);
            j = wEnd;
            continue;
          } else if (!/\s/.test(c)) {
            lastTok = c;
          }
          j++;
        }
        atPassAStmtBoundary = true;
        i = j;
        continue;
      }

      const ifaceMatch = rest.match(/^(?:export\s+(?:default\s+)?)?interface\s+[A-Za-z_$][\w$]*/);
      if (ifaceMatch) {
        let j = i + ifaceMatch[0].length;
        let aborted = false;
        while (j < src.length && src[j] !== '{') {
          const sub = skipStringOrComment(src, j, srcRegexStarts);
          if (sub > j) { j = sub; continue; }
          if (src[j] === '<') {
            const closeAngle = findMatchingAngle(src, j);
            if (closeAngle !== -1) {
              j = closeAngle + 1;
              continue;
            }
          } else if (src[j] === '(') {
            const closeParen = findMatchingPair(src, j, '(', ')');
            if (closeParen !== -1) {
              j = closeParen + 1;
              continue;
            }
          } else if (src[j] === '[') {
            const closeBracket = findMatchingPair(src, j, '[', ']');
            if (closeBracket !== -1) {
              j = closeBracket + 1;
              continue;
            }
          } else if (src[j] === ';') {
            aborted = true;
            break;
          }
          j++;
        }
        if (!aborted && j < src.length && src[j] === '{') {
          emitTypeDeclAsiSeparator();
          const closeBrace = findMatchingPair(src, j, '{', '}');
          atPassAStmtBoundary = true;
          i = closeBrace !== -1 ? closeBrace + 1 : src.length;
          continue;
        }
      }

      const exportTypeKwMatch = rest.match(/^export\s+type(?![A-Za-z0-9_$])/);
      if (exportTypeKwMatch) {
        const consumeImportAttributes = (pos: number): number => {
          const afterSpec = skipWsCommentsPassA(pos);
          const attrMatch = src.slice(afterSpec).match(/^(?:with|assert)(?![A-Za-z0-9_$])/);
          if (attrMatch) {
            const attrBrace = skipWsCommentsPassA(afterSpec + attrMatch[0].length);
            if (src[attrBrace] === '{') {
              const closeAttrBrace = findMatchingPair(src, attrBrace, '{', '}');
              if (closeAttrBrace !== -1) {
                return closeAttrBrace + 1;
              }
            }
          }
          return pos;
        };
        const afterType = skipWsCommentsPassA(i + exportTypeKwMatch[0].length);
        if (src[afterType] === '{') {
          const closeBraceIdx = findMatchingPair(src, afterType, '{', '}');
          if (closeBraceIdx !== -1) {
            emitTypeDeclAsiSeparator();
            let j = closeBraceIdx + 1;
            const afterBrace = skipWsCommentsPassA(j);
            if (/^from(?![A-Za-z0-9_$])/.test(src.slice(afterBrace))) {
              const strStart = skipWsCommentsPassA(afterBrace + 4);
              if (src[strStart] === "'" || src[strStart] === '"') {
                j = skipStringOrComment(src, strStart, srcRegexStarts);
                j = consumeImportAttributes(j);
              }
            }
            const semiMatch = src.slice(j).match(/^[ \t]*;/);
            if (semiMatch) j += semiMatch[0].length;
            atPassAStmtBoundary = true;
            i = j;
            continue;
          }
        } else if (src[afterType] === '*') {
          let k = skipWsCommentsPassA(afterType + 1);
          if (/^as(?![A-Za-z0-9_$])/.test(src.slice(k))) {
            k = skipWsCommentsPassA(k + 2);
            const nsMatch = src.slice(k).match(/^[A-Za-z_$][\w$]*/);
            if (nsMatch) k = skipWsCommentsPassA(k + nsMatch[0].length);
          }
          if (/^from(?![A-Za-z0-9_$])/.test(src.slice(k))) {
            const strStart = skipWsCommentsPassA(k + 4);
            if (src[strStart] === "'" || src[strStart] === '"') {
              let j = skipStringOrComment(src, strStart, srcRegexStarts);
              j = consumeImportAttributes(j);
              const semiMatch = src.slice(j).match(/^[ \t]*;/);
              if (semiMatch) j += semiMatch[0].length;
              emitTypeDeclAsiSeparator();
              atPassAStmtBoundary = true;
              i = j;
              continue;
            }
          }
        }
      }

      const typeMatch = rest.match(/^(?:export\s+)?type\s+[A-Za-z_$][\w$]*\s*(?:<|(?==))/);
      if (typeMatch) {
        emitTypeDeclAsiSeparator();
        let j = i + typeMatch[0].length;
        let bD = 0;
        let pD = 0;
        let brD = 0;
        let aD = 0;
        while (j < src.length) {
          const sub = skipStringOrComment(src, j);
          if (sub > j) { j = sub; continue; }
          const c = src[j];
          if (c === '{') bD++;
          else if (c === '}') { if (bD > 0) bD--; }
          else if (c === '(') pD++;
          else if (c === ')') { if (pD > 0) pD--; }
          else if (c === '[') brD++;
          else if (c === ']') { if (brD > 0) brD--; }
          else if (c === '<') aD++;
          else if (c === '>') {
            if (j > 0 && src[j - 1] === '=') { /* => */ }
            else if (aD > 0) aD--;
          } else if (c === ';' && bD === 0 && pD === 0 && brD === 0 && aD === 0) {
            j++;
            break;
          } else if (c === '\n' && bD === 0 && pD === 0 && brD === 0 && aD === 0) {
            const trimmedLine = src.slice(i, j).trim();
            if (trimmedLine.includes('=') && !trimmedLine.endsWith('=') && !trimmedLine.endsWith('|') && !trimmedLine.endsWith('&')) {
              const afterNl = src.slice(j + 1).trimStart();
              if (!afterNl.startsWith('|') && !afterNl.startsWith('&')) {
                j++;
                break;
              }
            }
          }
          j++;
        }
        atPassAStmtBoundary = true;
        i = j;
        continue;
      }
    }

    if (parenDepth === 0 && bracketDepth === 0 && atPassAStmtBoundary) {
      const rest = src.slice(i);
      const enumMatch = rest.match(/^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)\s*\{/);
      if (enumMatch && (!enumMatch[1] || braceDepth === 0)) {
        const openBraceIdx = i + enumMatch[0].length - 1;
        const closeBraceIdx = findMatchingPair(src, openBraceIdx, '{', '}');
        if (closeBraceIdx !== -1) {
          const isExported = Boolean(enumMatch[1]);
          const enumName = enumMatch[2];
          const body = src.slice(openBraceIdx + 1, closeBraceIdx);
          const rawEntries: string[] = [];
          let entryStart = 0;
          let epD = 0;
          let ebrD = 0;
          let ebD = 0;
          for (let ei = 0; ei < body.length; ei++) {
            const eSub = skipStringOrComment(body, ei);
            if (eSub > ei) {
              ei = eSub - 1;
              continue;
            }
            const ec = body[ei];
            if (ec === '(') epD++;
            else if (ec === ')') { if (epD > 0) epD--; }
            else if (ec === '[') ebrD++;
            else if (ec === ']') { if (ebrD > 0) ebrD--; }
            else if (ec === '{') ebD++;
            else if (ec === '}') { if (ebD > 0) ebD--; }
            else if (ec === ',' && epD === 0 && ebrD === 0 && ebD === 0) {
              rawEntries.push(body.slice(entryStart, ei));
              entryStart = ei + 1;
            }
          }
          rawEntries.push(body.slice(entryStart));

          const stripEnumComments = (raw: string): string => {
            let out = '';
            let k = 0;
            while (k < raw.length) {
              const sEnd = skipStringOrComment(raw, k);
              if (sEnd > k) {
                if (raw[k] === '/' && (raw[k + 1] === '/' || raw[k + 1] === '*')) {
                  out += ' ';
                } else {
                  out += raw.slice(k, sEnd);
                }
                k = sEnd;
                continue;
              }
              out += raw[k];
              k++;
            }
            return out.trim();
          };

          const entries = rawEntries.map(stripEnumComments).filter(Boolean);
          let nextNum: number | null = 0;
          const knownMembers = new Map<string, number>();
          const assignments: string[] = [];
          for (const entry of entries) {
            let eqIdx = -1;
            for (let k = 0; k < entry.length; k++) {
              const sEnd = skipStringOrComment(entry, k);
              if (sEnd > k) {
                k = sEnd - 1;
                continue;
              }
              if (entry[k] === '=') {
                eqIdx = k;
                break;
              }
            }
            if (eqIdx === -1) {
              const key = parseEnumMemberKey(entry);
              if (nextNum === null) {
                throw new Error(`Enum member '${key}' must have initializer.`);
              }
              assignments.push(`${enumName}[${enumName}[${JSON.stringify(key)}] = ${nextNum}] = ${JSON.stringify(key)};`);
              knownMembers.set(key, nextNum);
              nextNum++;
            } else {
              const key = parseEnumMemberKey(entry.slice(0, eqIdx));
              const valExpr = entry.slice(eqIdx + 1).trim();
              const constVal = evalConstEnumNumberExpr(valExpr, enumName, knownMembers);
              if (constVal !== null) {
                assignments.push(`${enumName}[${enumName}[${JSON.stringify(key)}] = ${constVal}] = ${JSON.stringify(key)};`);
                knownMembers.set(key, constVal);
                nextNum = constVal + 1;
              } else {
                const loweredVal = stripTypeScriptFallback(valExpr, { isExpression: true });
                assignments.push(`${enumName}[${JSON.stringify(key)}] = ${loweredVal};`);
                nextNum = null;
              }
            }
          }
          passA += `${isExported ? 'export ' : ''}var ${enumName};\n(function (${enumName}) {\n  ${assignments.join('\n  ')}\n})(${enumName} || (${enumName} = {}));`;
          lastPassACodeChar = ';';
          atPassAStmtBoundary = true;
          i = closeBraceIdx + 1;
          continue;
        }
      }
    }

    const ch = src[i];
    if (ch === '{') { braceDepth++; atPassAStmtBoundary = true; }
    else if (ch === '}') { if (braceDepth > 0) braceDepth--; atPassAStmtBoundary = true; }
    else if (ch === '(') { parenDepth++; atPassAStmtBoundary = false; }
    else if (ch === ')') { if (parenDepth > 0) parenDepth--; atPassAStmtBoundary = false; }
    else if (ch === '[') { bracketDepth++; atPassAStmtBoundary = false; }
    else if (ch === ']') { if (bracketDepth > 0) bracketDepth--; atPassAStmtBoundary = false; }
    else if (ch === ';' || ch === '\n' || ch === '\r') { atPassAStmtBoundary = true; }
    else if (ch !== ' ' && ch !== '\t') { atPassAStmtBoundary = false; }

    if (!/\s/.test(ch)) lastPassACodeChar = ch;
    passA += ch;
    i++;
  }

  const skipWsAndInlineCommentsForward = (s: string, pos: number): number => {
    let k = pos;
    while (k < s.length) {
      const sEnd = skipStringOrComment(s, k);
      if (sEnd > k && s[k] === '/' && (s[k + 1] === '/' || s[k + 1] === '*')) {
        k = sEnd;
        continue;
      }
      if (/\s/.test(s[k])) {
        k++;
        continue;
      }
      break;
    }
    return k;
  };

  const peekNonWsAfter = (s: string, pos: number): string => {
    return s.slice(skipWsAndInlineCommentsForward(s, pos));
  };

  const scanIdentOrNumericToken = (s: string, pos: number): { token: string; end: number } | null => {
    const ch = s[pos];
    if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = pos + 1;
      while (wEnd < s.length && /[A-Za-z0-9_$]/.test(s[wEnd])) wEnd++;
      return { token: s.slice(pos, wEnd), end: wEnd };
    }
    if (/[0-9]/.test(ch)) {
      const numMatch = s
        .slice(pos)
        .match(/^(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?n?)/);
      const numLen = numMatch ? numMatch[0].length : 1;
      return { token: s.slice(pos, pos + numLen), end: pos + numLen };
    }
    return null;
  };

  const hasFollowingArrowAtDepth0 = (s: string, afterArrowIdx: number): boolean => {
    let k = afterArrowIdx;
    let bD = 0;
    let pD = 0;
    let brD = 0;
    let aD = 0;
    let lastNonWs = '=>';
    while (k < s.length) {
      const sub = skipStringOrComment(s, k);
      if (sub > k) {
        if (s[k] === "'" || s[k] === '"' || s[k] === '`') {
          lastNonWs = s[k];
        }
        k = sub;
        continue;
      }
      const c = s[k];
      if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
        if (c === '=' && s[k + 1] === '>') {
          return true;
        }
        if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}' || c === ':') {
          return false;
        }
        if (c === '\n') {
          const afterNl = peekNonWsAfter(s, k + 1);
          const startsWithUnionOrIntersection =
            (afterNl.startsWith('|') && !afterNl.startsWith('||')) ||
            (afterNl.startsWith('&') && !afterNl.startsWith('&&'));
          if (
            lastNonWs !== '|' &&
            lastNonWs !== '&' &&
            lastNonWs !== '=>' &&
            !MULTILINE_UNARY_TYPE_OPERATORS.has(lastNonWs) &&
            !startsWithUnionOrIntersection &&
            !afterNl.startsWith('=>')
          ) {
            return false;
          }
        }
      }
      if (c === '{') bD++;
      else if (c === '}' && bD > 0) bD--;
      else if (c === '(') pD++;
      else if (c === ')' && pD > 0) pD--;
      else if (c === '[') brD++;
      else if (c === ']' && brD > 0) brD--;
      else if (c === '<') aD++;
      else if (c === '>') {
        if (k > 0 && s[k - 1] === '=') { /* => */ }
        else if (aD > 0) aD--;
      }
      if (!/\s/.test(c)) {
        const tok = scanIdentOrNumericToken(s, k);
        if (tok) {
          lastNonWs = tok.token;
          k = tok.end;
          continue;
        }
        lastNonWs = c;
      }
      k++;
    }
    return false;
  };

  const isFunctionTypeArrowSegment = (s: string, segStart: number, arrowPos: number): boolean => {
    let p = segStart;
    const skipWs = () => {
      while (p < arrowPos) {
        const sub = skipStringOrComment(s, p);
        if (sub > p && s[p] === '/' && (s[p + 1] === '/' || s[p + 1] === '*')) { p = sub; continue; }
        if (/\s/.test(s[p])) { p++; continue; }
        break;
      }
    };
    skipWs();
    const prefixSlice = s.slice(p, arrowPos);
    const newMatch = prefixSlice.match(/^(?:abstract\s+)?new\s+/);
    if (newMatch) {
      p += newMatch[0].length;
      skipWs();
    }
    if (p < arrowPos && s[p] === '<') {
      const closeAngle = findMatchingAngle(s, p);
      if (closeAngle === -1 || closeAngle >= arrowPos) return false;
      p = closeAngle + 1;
      skipWs();
    }
    if (p >= arrowPos || s[p] !== '(') return false;
    const closeParen = findMatchingPair(s, p, '(', ')');
    if (closeParen === -1 || closeParen >= arrowPos) return false;
    const inner = s.slice(p + 1, closeParen);
    if (!isValidArrowParamList(inner)) return false;
    p = closeParen + 1;
    skipWs();
    return p === arrowPos;
  };

  // Pass B: Strip generic type params, class member annotations, parameter/return/var annotations, and `as`/`satisfies`

  const skipTypeExpr = (s: string, start: number, stopChars: Set<string>, stopOnBinOp = false): number => {
    let j = start;
    let segStart = start;
    let bD = 0;
    let pD = 0;
    let brD = 0;
    let aD = 0;
    let awaitingCondQuestion = 0;
    let openCondColons = 0;
    let lastNonWsToken = '';
    let lastTokenWasCondColon = false;
    while (j < s.length) {
      const sub = skipStringOrComment(s, j);
      if (sub > j) {
        if (bD === 0 && pD === 0 && brD === 0 && aD === 0 && (s[j] === "'" || s[j] === '"' || s[j] === '`')) {
          lastNonWsToken = s[j];
          lastTokenWasCondColon = false;
        }
        j = sub;
        continue;
      }
      const c = s[j];
      if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
        if (c === '=' && s[j + 1] === '>') {
          if (stopChars.has('=>')) {
            if (isFunctionTypeArrowSegment(s, segStart, j) && hasFollowingArrowAtDepth0(s, j + 2)) {
              lastNonWsToken = '=>';
              lastTokenWasCondColon = false;
              j += 2;
              segStart = j;
              continue;
            }
            break;
          }
          lastNonWsToken = '=>';
          lastTokenWasCondColon = false;
          j += 2;
          continue;
        }
        if (
          lastNonWsToken !== '' &&
          lastNonWsToken !== '.' &&
          (j === start || !/[A-Za-z0-9_$]/.test(s[j - 1])) &&
          /^extends(?![A-Za-z0-9_$])/.test(s.slice(j))
        ) {
          awaitingCondQuestion++;
          lastNonWsToken = 'extends';
          lastTokenWasCondColon = false;
          j += 7;
          continue;
        }
        if (c === '?' && s[j + 1] !== '?' && !(s[j + 1] === '.' && !/[0-9]/.test(s[j + 2] || ''))) {
          if (awaitingCondQuestion > 0) {
            awaitingCondQuestion--;
            openCondColons++;
            lastNonWsToken = '?';
            lastTokenWasCondColon = false;
            j++;
            continue;
          }
          if (stopChars.has('?') || stopOnBinOp) {
            break;
          }
        }
        if (c === ':') {
          if (openCondColons > 0) {
            openCondColons--;
            lastNonWsToken = ':';
            lastTokenWasCondColon = true;
            j++;
            continue;
          }
          if (stopChars.has(':') || stopOnBinOp) {
            break;
          }
        }
        if (c === '{' && stopChars.has('{')) {
          const isTypeLiteralStart =
            lastNonWsToken === '' ||
            lastNonWsToken === '|' ||
            lastNonWsToken === '&' ||
            lastNonWsToken === '=>' ||
            lastNonWsToken === 'is' ||
            lastNonWsToken === 'asserts' ||
            lastNonWsToken === '?' ||
            lastNonWsToken === ':' ||
            lastNonWsToken === 'extends';
          if (!isTypeLiteralStart) {
            break;
          }
        } else if (c === '\n' && (stopChars.has('\n') || stopOnBinOp)) {
          const afterNl = peekNonWsAfter(s, j + 1);
          const startsWithUnionOrIntersection =
            (afterNl.startsWith('|') && !afterNl.startsWith('||')) ||
            (afterNl.startsWith('&') && !afterNl.startsWith('&&'));
          const startsWithExtends = /^extends(?![A-Za-z0-9_$])/.test(afterNl);
          const isMultilineTypeCont =
            lastNonWsToken === '' ||
            lastNonWsToken === '|' ||
            lastNonWsToken === '&' ||
            lastNonWsToken === '=>' ||
            lastNonWsToken === '?' ||
            lastNonWsToken === 'extends' ||
            MULTILINE_UNARY_TYPE_OPERATORS.has(lastNonWsToken) ||
            lastTokenWasCondColon ||
            startsWithUnionOrIntersection ||
            startsWithExtends ||
            afterNl.startsWith('=>') ||
            (awaitingCondQuestion > 0 && afterNl.startsWith('?')) ||
            (openCondColons > 0 && afterNl.startsWith(':'));
          if (!isMultilineTypeCont) {
            break;
          }
        } else if (stopChars.has(c)) {
          break;
        }
        if (stopOnBinOp) {
          if (
            c === '+' ||
            (c === '-' && lastNonWsToken !== '') ||
            c === '*' ||
            c === '/' ||
            c === '%' ||
            c === '^' ||
            (c === '&' && s[j + 1] === '&') ||
            (c === '|' && s[j + 1] === '|') ||
            (c === '?' && s[j + 1] === '?') ||
            (c === '=' && s[j + 1] === '=') ||
            (c === '!' && s[j + 1] === '=') ||
            (c === '>' && (j === 0 || s[j - 1] !== '='))
          ) {
            break;
          }
          if (c === '<') {
            if (s[j + 1] === '=') break;
            const cannotBeGeneric =
              lastNonWsToken === '' ||
              NON_GENERIC_TYPE_KEYWORDS.has(lastNonWsToken) ||
              lastNonWsToken === ')' ||
              lastNonWsToken === ']' ||
              lastNonWsToken === '}' ||
              lastNonWsToken === '>' ||
              lastNonWsToken === "'" ||
              lastNonWsToken === '"' ||
              lastNonWsToken === '`' ||
              /^\d/.test(lastNonWsToken);
            if (cannotBeGeneric && lastNonWsToken !== '') {
              break;
            }
            const closeAngle = findMatchingAngle(s, j);
            if (closeAngle === -1 || !isLikelyTypeArgList(s.slice(j + 1, closeAngle))) {
              break;
            }
          }
          if (
            lastNonWsToken !== '' &&
            (j === start || !/[A-Za-z0-9_$]/.test(s[j - 1])) &&
            /^(?:in|instanceof)(?![A-Za-z0-9_$])/.test(s.slice(j))
          ) {
            break;
          }
        }
        if (!/\s/.test(c)) {
          lastTokenWasCondColon = false;
          const tok = scanIdentOrNumericToken(s, j);
          if (tok) {
            lastNonWsToken = tok.token;
            j = tok.end;
            continue;
          }
          lastNonWsToken = c;
        }
      }
      if (c === '{') bD++;
      else if (c === '}') {
        if (bD === 0) break;
        bD--;
        if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
          lastNonWsToken = '}';
          lastTokenWasCondColon = false;
        }
      } else if (c === '(') pD++;
      else if (c === ')') {
        if (pD === 0) break;
        pD--;
        if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
          lastNonWsToken = ')';
          lastTokenWasCondColon = false;
        }
      } else if (c === '[') brD++;
      else if (c === ']') {
        if (brD === 0) break;
        brD--;
        if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
          lastNonWsToken = ']';
          lastTokenWasCondColon = false;
        }
      } else if (c === '<') aD++;
      else if (c === '>') {
        if (j > 0 && s[j - 1] === '=') { /* => */ }
        else if (aD > 0) {
          aD--;
          if (bD === 0 && pD === 0 && brD === 0 && aD === 0) {
            lastNonWsToken = '>';
            lastTokenWasCondColon = false;
          }
        }
      }
      j++;
    }
    return j;
  };

  const stripParamAnnotations = (paramsSrc: string): string => {
    let out = '';
    let k = 0;
    let bD = 0;
    let pD = 0;
    let brD = 0;
    while (k < paramsSrc.length) {
      const sub = skipStringOrComment(paramsSrc, k);
      if (sub > k) { out += paramsSrc.slice(k, sub); k = sub; continue; }
      if (bD === 0 && pD === 0 && brD === 0) {
        const modMatch = paramsSrc.slice(k).match(/^(?:public|private|protected|readonly|override)\s+/);
        if (modMatch && (k === 0 || /[,(\s]/.test(paramsSrc[k - 1]))) {
          k += modMatch[0].length;
          continue;
        }
        if (paramsSrc[k] === '?') {
          let afterIdx = k + 1;
          while (afterIdx < paramsSrc.length) {
            const cSub = skipStringOrComment(paramsSrc, afterIdx);
            if (cSub > afterIdx && paramsSrc[afterIdx] === '/' && (paramsSrc[afterIdx + 1] === '/' || paramsSrc[afterIdx + 1] === '*')) {
              afterIdx = cSub;
              continue;
            }
            if (/\s/.test(paramsSrc[afterIdx])) {
              afterIdx++;
              continue;
            }
            break;
          }
          const afterCh = afterIdx < paramsSrc.length ? paramsSrc[afterIdx] : '';
          if (afterCh === '' || afterCh === ':' || afterCh === ',' || afterCh === '=') {
            k++;
            continue;
          }
        }
        if (paramsSrc[k] === ':') {
          k = skipTypeExpr(paramsSrc, k + 1, new Set([',', '=']));
          continue;
        }
      }
      if (
        pD === 0 &&
        paramsSrc[k] === '=' &&
        paramsSrc[k + 1] !== '>' &&
        paramsSrc[k + 1] !== '=' &&
        paramsSrc[k - 1] !== '!' &&
        paramsSrc[k - 1] !== '<' &&
        paramsSrc[k - 1] !== '>' &&
        paramsSrc[k - 1] !== '='
      ) {
        let defEnd = k + 1;
        let db = 0;
        let dp = 0;
        let dbr = 0;
        while (defEnd < paramsSrc.length) {
          const dSub = skipStringOrComment(paramsSrc, defEnd);
          if (dSub > defEnd) {
            defEnd = dSub;
            continue;
          }
          const dc = paramsSrc[defEnd];
          if (db === 0 && dp === 0 && dbr === 0) {
            if (dc === ',') break;
            if ((bD > 0 || brD > 0) && (dc === '}' || dc === ']')) break;
          }
          if (dc === '{') db++;
          else if (dc === '}') {
            if (db === 0) break;
            db--;
          } else if (dc === '(') dp++;
          else if (dc === ')') {
            if (dp === 0) break;
            dp--;
          } else if (dc === '[') dbr++;
          else if (dc === ']') {
            if (dbr === 0) break;
            dbr--;
          }
          defEnd++;
        }
        const defSlice = paramsSrc.slice(k + 1, defEnd);
        out += '=' + stripTypeScriptFallback(defSlice, { isExpression: true });
        k = defEnd;
        continue;
      }
      const c = paramsSrc[k];
      if (c === '{') bD++;
      else if (c === '}' && bD > 0) bD--;
      else if (c === '(') pD++;
      else if (c === ')' && pD > 0) pD--;
      else if (c === '[') brD++;
      else if (c === ']' && brD > 0) brD--;
      out += c;
      k++;
    }
    return out;
  };

  const stripLeadingTrailingWsAndComments = (src: string): string => {
    let first = -1;
    let lastEnd = 0;
    let k = 0;
    while (k < src.length) {
      const sub = skipStringOrComment(src, k);
      if (sub > k) {
        if (src[k] === '/' && (src[k + 1] === '/' || src[k + 1] === '*')) {
          k = sub;
          continue;
        }
        if (first === -1) first = k;
        lastEnd = sub;
        k = sub;
        continue;
      }
      if (/\s/.test(src[k])) {
        k++;
        continue;
      }
      if (first === -1) first = k;
      lastEnd = k + 1;
      k++;
    }
    return first === -1 ? '' : src.slice(first, lastEnd);
  };

  const splitTopLevelCommas = (inner: string): string[] => {
    const parts: string[] = [];
    let start = 0;
    let bD = 0;
    let pD = 0;
    let brD = 0;
    let aD = 0;
    for (let k = 0; k < inner.length; k++) {
      const sub = skipStringOrComment(inner, k);
      if (sub > k) {
        k = sub - 1;
        continue;
      }
      const c = inner[k];
      if (c === '{') bD++;
      else if (c === '}' && bD > 0) bD--;
      else if (c === '(') pD++;
      else if (c === ')' && pD > 0) pD--;
      else if (c === '[') brD++;
      else if (c === ']' && brD > 0) brD--;
      else if (c === '<') aD++;
      else if (c === '>') {
        if (k > 0 && inner[k - 1] === '=') { /* => */ }
        else if (aD > 0) aD--;
      } else if (c === ',' && bD === 0 && pD === 0 && brD === 0 && aD === 0) {
        parts.push(inner.slice(start, k));
        start = k + 1;
      }
    }
    parts.push(inner.slice(start));
    return parts;
  };

  const findFirstTopLevelChar = (src: string, targets: Set<string>): number => {
    let bD = 0;
    let pD = 0;
    let brD = 0;
    for (let k = 0; k < src.length; k++) {
      const sub = skipStringOrComment(src, k);
      if (sub > k) {
        k = sub - 1;
        continue;
      }
      const c = src[k];
      if (c === '{') bD++;
      else if (c === '}' && bD > 0) bD--;
      else if (c === '(') pD++;
      else if (c === ')' && pD > 0) pD--;
      else if (c === '[') brD++;
      else if (c === ']' && brD > 0) brD--;
      else if (bD === 0 && pD === 0 && brD === 0 && targets.has(c)) {
        if (
          c === '=' &&
          (src[k + 1] === '>' ||
            src[k + 1] === '=' ||
            src[k - 1] === '!' ||
            src[k - 1] === '<' ||
            src[k - 1] === '>' ||
            src[k - 1] === '=')
        ) {
          continue;
        }
        return k;
      }
    }
    return -1;
  };

  const isValidObjectKey = (rawKey: string): boolean => {
    const key = stripLeadingTrailingWsAndComments(rawKey);
    if (!key) return false;
    if (/^[A-Za-z_$][\w$]*$/.test(key)) return true;
    if (/^(?:\d+(?:\.\d+)?)$/.test(key)) return true;
    if ((key[0] === "'" || key[0] === '"') && skipStringOrComment(key, 0) === key.length) return true;
    if (key[0] === '[' && findMatchingPair(key, 0, '[', ']') === key.length - 1) return true;
    return false;
  };

  const isValidBindingTarget = (rawTarget: string): boolean => {
    const t = stripLeadingTrailingWsAndComments(rawTarget);
    if (!t) return false;
    if (/^[A-Za-z_$][\w$]*$/.test(t)) return true;
    if (t[0] === '{') {
      const closeIdx = findMatchingPair(t, 0, '{', '}');
      if (closeIdx !== t.length - 1) return false;
      return isValidObjectPattern(t.slice(1, closeIdx));
    }
    if (t[0] === '[') {
      const closeIdx = findMatchingPair(t, 0, '[', ']');
      if (closeIdx !== t.length - 1) return false;
      return isValidArrayPattern(t.slice(1, closeIdx));
    }
    return false;
  };

  const isValidObjectPattern = (inner: string): boolean => {
    if (!inner.trim()) return true;
    const parts = splitTopLevelCommas(inner);
    if (parts.length > 1 && parts[parts.length - 1].trim() === '') {
      parts.pop();
    }
    for (const rawPart of parts) {
      const part = stripLeadingTrailingWsAndComments(rawPart);
      if (!part) return false;
      if (part.startsWith('...')) {
        if (!isValidBindingTarget(part.slice(3))) return false;
        continue;
      }
      const sepIdx = findFirstTopLevelChar(part, new Set([':', '=']));
      if (sepIdx === -1) {
        if (!/^[A-Za-z_$][\w$]*$/.test(part)) return false;
        continue;
      }
      if (part[sepIdx] === '=') {
        const keyIdent = stripLeadingTrailingWsAndComments(part.slice(0, sepIdx));
        if (!/^[A-Za-z_$][\w$]*$/.test(keyIdent)) return false;
        continue;
      }
      const propKey = part.slice(0, sepIdx);
      if (!isValidObjectKey(propKey)) return false;
      const rhs = part.slice(sepIdx + 1);
      const eqIdx = findFirstTopLevelChar(rhs, new Set(['=']));
      const targetPart = eqIdx === -1 ? rhs : rhs.slice(0, eqIdx);
      if (!isValidBindingTarget(targetPart)) return false;
    }
    return true;
  };

  const isValidArrayPattern = (inner: string): boolean => {
    if (!inner.trim()) return true;
    const parts = splitTopLevelCommas(inner);
    for (const rawPart of parts) {
      const part = stripLeadingTrailingWsAndComments(rawPart);
      if (!part) continue;
      if (part.startsWith('...')) {
        if (!isValidBindingTarget(part.slice(3))) return false;
        continue;
      }
      const eqIdx = findFirstTopLevelChar(part, new Set(['=']));
      const targetPart = eqIdx === -1 ? part : part.slice(0, eqIdx);
      if (!isValidBindingTarget(targetPart)) return false;
    }
    return true;
  };

  const isValidArrowParamList = (paramsSrc: string): boolean => {
    const trimmedAll = paramsSrc.trim();
    if (!trimmedAll) return true;
    const segments = splitTopLevelCommas(paramsSrc);
    if (segments.length > 1 && segments[segments.length - 1].trim() === '') {
      segments.pop();
    }

    for (const rawSeg of segments) {
      let pos = 0;
      const skipWsAndComments = () => {
        while (pos < rawSeg.length) {
          const sub = skipStringOrComment(rawSeg, pos);
          if (sub > pos && rawSeg[pos] === '/' && (rawSeg[pos + 1] === '/' || rawSeg[pos + 1] === '*')) {
            pos = sub;
            continue;
          }
          if (/\s/.test(rawSeg[pos])) {
            pos++;
            continue;
          }
          break;
        }
      };

      skipWsAndComments();
      if (pos >= rawSeg.length) return false;

      if (rawSeg.startsWith('...', pos)) {
        pos += 3;
        skipWsAndComments();
      }

      const modMatch = rawSeg.slice(pos).match(/^(?:public|private|protected|readonly|override)\s+/);
      if (modMatch) {
        pos += modMatch[0].length;
        skipWsAndComments();
      }

      if (pos >= rawSeg.length) return false;

      if (rawSeg[pos] === '{' || rawSeg[pos] === '[') {
        const closeChar = rawSeg[pos] === '{' ? '}' : ']';
        const closePos = findMatchingPair(rawSeg, pos, rawSeg[pos], closeChar);
        if (closePos === -1) return false;
        const inner = rawSeg.slice(pos + 1, closePos);
        if (rawSeg[pos] === '{' ? !isValidObjectPattern(inner) : !isValidArrayPattern(inner)) {
          return false;
        }
        pos = closePos + 1;
      } else {
        const identMatch = rawSeg.slice(pos).match(/^[A-Za-z_$][\w$]*/);
        if (!identMatch) return false;
        pos += identMatch[0].length;
      }

      skipWsAndComments();
      if (pos < rawSeg.length && rawSeg[pos] === '?') {
        pos++;
        skipWsAndComments();
        if (pos < rawSeg.length && rawSeg[pos] !== ':' && !(rawSeg[pos] === '=' && rawSeg[pos + 1] !== '>')) {
          return false;
        }
      }

      if (pos < rawSeg.length && rawSeg[pos] === ':') {
        pos = skipTypeExpr(rawSeg, pos + 1, new Set(['=']));
        skipWsAndComments();
      }

      if (pos >= rawSeg.length) continue;

      if (rawSeg[pos] === '=' && rawSeg[pos + 1] !== '>') {
        continue;
      }

      return false;
    }

    return true;
  };

  const isPlausibleReturnTypeSlice = (slice: string): boolean => {
    let bD = 0;
    let pD = 0;
    let brD = 0;
    let sawExtends = false;
    for (let k = 0; k < slice.length; k++) {
      const sub = skipStringOrComment(slice, k);
      if (sub > k) {
        k = sub - 1;
        continue;
      }
      const c = slice[k];
      if (c === '{') bD++;
      else if (c === '}' && bD > 0) bD--;
      else if (c === '(') pD++;
      else if (c === ')' && pD > 0) pD--;
      else if (c === '[') brD++;
      else if (c === ']' && brD > 0) brD--;
      else if (bD === 0 && pD === 0 && brD === 0) {
        if (c === ';') return false;
        if (c === '?') {
          if (slice[k + 1] === '?') return false;
          if (slice[k + 1] === '.' && !/[0-9]/.test(slice[k + 2] || '')) return false;
          if (!sawExtends) return false;
        }
        if (/[A-Za-z_$]/.test(c) && (k === 0 || !isIdentChar(slice[k - 1]))) {
          if (/^extends(?![A-Za-z0-9_$])/.test(slice.slice(k))) {
            sawExtends = true;
          }
        }
      }
    }
    return true;
  };

  const hasBalancingTernaryColon = (src: string, arrowIdx: number, neededColons = 1): boolean => {
    if (neededColons <= 0) return false;
    let k = arrowIdx + 2;
    let unmatchedColons = 0;
    const skipWsAndComments = () => {
      while (k < src.length) {
        const sub = skipStringOrComment(src, k);
        if (sub > k && src[k] === '/' && (src[k + 1] === '/' || src[k + 1] === '*')) {
          k = sub;
          continue;
        }
        if (/\s/.test(src[k])) {
          k++;
          continue;
        }
        break;
      }
    };
    skipWsAndComments();
    if (k >= src.length) return false;
    if (src[k] === '{') {
      const closeBrace = findMatchingPair(src, k, '{', '}');
      if (closeBrace === -1) return false;
      k = closeBrace + 1;
      skipWsAndComments();
      if (k >= src.length || src[k] !== ':') return false;
      unmatchedColons++;
      if (unmatchedColons >= neededColons) return true;
      k++;
    }

    let lbD = 0;
    let lpD = 0;
    let lbrD = 0;
    let nestedTernary = 0;
    let lastNonWs = unmatchedColons > 0 ? ':' : '';
    const parenStack: Array<{ start: number; canBeArrowParams: boolean }> = [];
    let lastClosedParen: { start: number; end: number; canBeArrowParams: boolean } | null = null;
    const isArrowParamsPrefix = (pos: number): boolean => {
      let p = pos - 1;
      while (p >= 0 && /\s/.test(src[p])) p--;
      if (p < 0) return true;
      const prev = src[p];
      if (prev === ')' || prev === ']' || prev === "'" || prev === '"' || prev === '`') {
        return false;
      }
      if (isIdentChar(prev)) {
        let wStart = p;
        while (wStart > 0 && isIdentChar(src[wStart - 1])) wStart--;
        const word = src.slice(wStart, p + 1);
        return (
          word === 'async' ||
          word === 'return' ||
          word === 'yield' ||
          word === 'await' ||
          word === 'typeof' ||
          word === 'throw' ||
          word === 'case'
        );
      }
      return true;
    };
    while (k < src.length) {
      const sub = skipStringOrComment(src, k);
      if (sub > k) {
        if (src[k] === "'" || src[k] === '"' || src[k] === '`') {
          lastNonWs = src[k];
          lastClosedParen = null;
        }
        k = sub;
        continue;
      }
      const c = src[k];
      if (lbD === 0 && lpD === 0 && lbrD === 0) {
        if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}') {
          return false;
        }
        if (c === '\n') {
          let nextK = k + 1;
          while (nextK < src.length) {
            const nextSub = skipStringOrComment(src, nextK);
            if (nextSub > nextK && src[nextK] === '/' && (src[nextK + 1] === '/' || src[nextK + 1] === '*')) {
              nextK = nextSub;
              continue;
            }
            if (src[nextK] === ' ' || src[nextK] === '\t' || src[nextK] === '\r' || src[nextK] === '\n') {
              nextK++;
              continue;
            }
            break;
          }
          if (nextK >= src.length) return false;
          const nextCh = src[nextK];
          if (
            nextCh !== ':' &&
            !/[+\-*/%&|^?:.<>=!]/.test(nextCh) &&
            !/[+\-*/%&|^?:.<>=!(,[{]/.test(lastNonWs)
          ) {
            return false;
          }
        }
        if (c === '?') {
          if (src[k + 1] === '?') {
            lastNonWs = '?';
            lastClosedParen = null;
            k += 2;
            continue;
          }
          if (src[k + 1] === '.' && !/[0-9]/.test(src[k + 2] || '')) {
            lastNonWs = '.';
            lastClosedParen = null;
            k += 2;
            continue;
          }
          nestedTernary++;
          lastNonWs = '?';
          lastClosedParen = null;
          k++;
          continue;
        }
        if (c === ':') {
          if (lastNonWs === ')' && lastClosedParen && lastClosedParen.canBeArrowParams) {
            const paramInner = src.slice(lastClosedParen.start + 1, lastClosedParen.end);
            if (isValidArrowParamList(paramInner)) {
              const retTypeEnd = skipTypeExpr(src, k + 1, new Set(['=>', ';', '\n']));
              const nextArrow = skipWsAndInlineCommentsForward(src, retTypeEnd);
              if (src.slice(nextArrow, nextArrow + 2) === '=>' && isPlausibleReturnTypeSlice(src.slice(k + 1, retTypeEnd))) {
                k = nextArrow + 2;
                lastNonWs = '>';
                lastClosedParen = null;
                continue;
              }
            }
          }
          if (nestedTernary > 0) {
            nestedTernary--;
            lastNonWs = ':';
            lastClosedParen = null;
            k++;
            continue;
          }
          unmatchedColons++;
          if (unmatchedColons >= neededColons) return true;
          lastNonWs = ':';
          lastClosedParen = null;
          k++;
          continue;
        }
      }
      if (c === '{') lbD++;
      else if (c === '}') {
        if (lbD === 0) return false;
        lbD--;
      } else if (c === '(') {
        if (lbD === 0 && lpD === 0 && lbrD === 0) {
          parenStack.push({ start: k, canBeArrowParams: isArrowParamsPrefix(k) });
        }
        lpD++;
      } else if (c === ')') {
        if (lpD === 0) return false;
        lpD--;
        if (lbD === 0 && lpD === 0 && lbrD === 0) {
          const entry = parenStack.pop();
          lastClosedParen = entry ? { start: entry.start, end: k, canBeArrowParams: entry.canBeArrowParams } : null;
        }
      } else if (c === '[') lbrD++;
      else if (c === ']') {
        if (lbrD === 0) return false;
        lbrD--;
      }
      if (!/\s/.test(c)) {
        lastNonWs = c;
        if (c !== ')' || lbD !== 0 || lpD !== 0 || lbrD !== 0) {
          lastClosedParen = null;
        }
      }
      k++;
    }
    return false;
  };

  // Track brace kinds, class body depths, class field initializers, active ternary `?` depths, control-header parens, and var-declarator lists in Pass B
  const classBodyDepths: Array<{ bD: number; pD: number; brD: number }> = [];
  const classFieldInitActive: boolean[] = [];
  const braceKindStack: Array<'object' | 'block' | 'class' | 'class_expr' | 'fn_expr'> = [];
  const activeTernaryDepths: Array<{ bD: number; pD: number; brD: number }> = [];
  const activeVarDecls: Array<{ bD: number; pD: number; brD: number; expectingBinding: boolean }> = [];
  const parenIsControlStack: boolean[] = [];
  let lastClosedParenWasControl = false;
  let lastClosedBraceKind: 'object' | 'block' | 'class' | 'class_expr' | 'fn_expr' | null = null;
  let nextOpenBraceKind: 'block' | 'fn_expr' | null = null;
  let lastColonWasTernary = false;
  let lastEmitToken = '';
  let prevEmitToken = '';
  const updateLastEmitToken = (tok: string): void => {
    prevEmitToken = lastEmitToken;
    lastEmitToken = tok;
  };
  let lastEmitOnSameLine = true;
  let atPassBStmtBoundary = true;
  let curBraceDepth = 0;
  let curParenDepth = 0;
  let curBracketDepth = 0;

  let passB = '';

  const tryParseMethodSignatureAfterName = (
    nameEndIdx: number,
    allowAbstractSemi = false
  ): {
    afterGenerics: number;
    closeParen: number;
    afterParen: number;
    isAbstractSemi: boolean;
    hasBrace: boolean;
  } | null => {
    let afterGenerics = skipWsAndInlineCommentsForward(passA, nameEndIdx);
    if (passA[afterGenerics] === '<') {
      const closeAngle = findMatchingAngle(passA, afterGenerics);
      if (closeAngle !== -1) {
        afterGenerics = skipWsAndInlineCommentsForward(passA, closeAngle + 1);
      }
    }
    if (passA[afterGenerics] !== '(') return null;
    const closeParen = findMatchingPair(passA, afterGenerics, '(', ')');
    if (closeParen === -1) return null;
    let afterParen = closeParen + 1;
    const retColonIdx = skipWsAndInlineCommentsForward(passA, afterParen);
    if (passA[retColonIdx] === ':') {
      afterParen = skipTypeExpr(passA, retColonIdx + 1, new Set(['{', ';', '\n']));
    }
    const nextIdx = skipWsAndInlineCommentsForward(passA, afterParen);
    if (allowAbstractSemi && nextIdx < passA.length && passA[nextIdx] === ';') {
      return { afterGenerics, closeParen, afterParen: nextIdx + 1, isAbstractSemi: true, hasBrace: false };
    }
    if (nextIdx < passA.length && passA[nextIdx] === '{') {
      return { afterGenerics, closeParen, afterParen, isAbstractSemi: false, hasBrace: true };
    }
    return null;
  };

  const isExprStartPrefix = (): boolean => {
    if (options?.isExpression && lastEmitToken === '') return true;
    if (FN_EXPR_PREV_TOKENS.has(lastEmitToken)) return true;
    if (lastEmitToken === ':') {
      const parentKind = braceKindStack[braceKindStack.length - 1];
      return parentKind === 'object' || lastColonWasTernary;
    }
    return false;
  };

  const classifyOpenBrace = (): 'object' | 'block' | 'fn_expr' => {
    if (nextOpenBraceKind) return nextOpenBraceKind;
    if (options?.isExpression && lastEmitToken === '') return 'object';
    if (
      lastEmitToken === '=>' ||
      lastEmitToken === ')' ||
      lastEmitToken === 'else' ||
      lastEmitToken === 'try' ||
      lastEmitToken === 'finally' ||
      lastEmitToken === 'do'
    ) {
      return 'block';
    }
    const parentKind = braceKindStack[braceKindStack.length - 1];
    if (lastEmitToken === ':') {
      return parentKind === 'object' || lastColonWasTernary ? 'object' : 'block';
    }
    if (
      lastEmitToken === '=' ||
      lastEmitToken === '(' ||
      lastEmitToken === '[' ||
      lastEmitToken === ',' ||
      lastEmitToken === '?' ||
      lastEmitToken === '!' ||
      lastEmitToken === '~' ||
      lastEmitToken === '+' ||
      lastEmitToken === '-' ||
      lastEmitToken === '*' ||
      lastEmitToken === '/' ||
      lastEmitToken === '%' ||
      lastEmitToken === '^' ||
      lastEmitToken === '&' ||
      lastEmitToken === '|' ||
      lastEmitToken === '<' ||
      lastEmitToken === '>' ||
      lastEmitToken === '&&' ||
      lastEmitToken === '||' ||
      lastEmitToken === '??' ||
      lastEmitToken === '...' ||
      lastEmitToken === 'return' ||
      lastEmitToken === 'yield' ||
      lastEmitToken === 'await' ||
      lastEmitToken === 'throw' ||
      lastEmitToken === 'default'
    ) {
      return 'object';
    }
    return 'block';
  };

  const isControlParenPrefix = (): boolean => {
    if (
      lastEmitToken === 'if' ||
      lastEmitToken === 'while' ||
      lastEmitToken === 'for' ||
      lastEmitToken === 'with'
    ) {
      return true;
    }
    return lastEmitToken === 'await' && prevEmitToken === 'for';
  };

  const isPostfixNonNullPosition = (): boolean => {
    if (!lastEmitOnSameLine || !lastEmitToken) return false;
    if (lastEmitToken === ']') return true;
    if (lastEmitToken === ')') return !lastClosedParenWasControl;
    if (lastEmitToken === '}') {
      return (
        lastClosedBraceKind === 'object' ||
        lastClosedBraceKind === 'fn_expr' ||
        lastClosedBraceKind === 'class_expr'
      );
    }
    if (lastEmitToken === "'" || lastEmitToken === '"' || lastEmitToken === '`') return true;
    if (lastEmitToken.startsWith('.')) return lastEmitToken.length > 1;
    if (/^[A-Za-z0-9_$]/.test(lastEmitToken)) {
      return !NON_POSTFIX_KEYWORDS.has(lastEmitToken);
    }
    return false;
  };

  const isGenericFnTypeStart = (s: string, pos: number): boolean => {
    if (s[pos] !== '<') return false;
    const closeAngle = findMatchingAngle(s, pos);
    if (closeAngle === -1 || !isLikelyTypeArgList(s.slice(pos + 1, closeAngle))) return false;
    const afterAngle = skipWsAndInlineCommentsForward(s, closeAngle + 1);
    if (s[afterAngle] !== '(') return false;
    const closeParen = findMatchingPair(s, afterAngle, '(', ')');
    if (closeParen === -1) return false;
    if (!isValidArrowParamList(s.slice(afterAngle + 1, closeParen))) return false;
    const afterParen = skipWsAndInlineCommentsForward(s, closeParen + 1);
    return s.slice(afterParen, afterParen + 2) === '=>';
  };

  const getLastCodeCharOnCurrentLine = (): string => {
    const lineStart = passB.lastIndexOf('\n') + 1;
    const line = passB.slice(lineStart);
    let last = '';
    let k = 0;
    while (k < line.length) {
      const sEnd = skipStringOrComment(line, k);
      if (sEnd > k) {
        if (line[k] === "'" || line[k] === '"' || line[k] === '`') {
          last = line[k];
        }
        k = sEnd;
        continue;
      }
      if (!/\s/.test(line[k])) {
        last = line[k];
      }
      k++;
    }
    return last;
  };

  const passARegexStarts = getRegexStartPositions(passA, isExpr);

  const isPrevNonWsDot = (): boolean => lastEmitToken === '.';
  const parseMemberKey = (
    pos: number,
    allowPrivate: boolean
  ): { keyText: string; endIdx: number } | null => {
    if (pos >= passA.length) return null;
    if (passA[pos] === '[') {
      const closeBracket = findMatchingPair(passA, pos, '[', ']');
      if (closeBracket === -1) return null;
      return {
        keyText: `[${stripTypeScriptFallback(passA.slice(pos + 1, closeBracket), { isExpression: true })}]`,
        endIdx: closeBracket + 1,
      };
    }
    if (passA[pos] === "'" || passA[pos] === '"') {
      const strEnd = skipStringOrComment(passA, pos);
      if (strEnd <= pos) return null;
      return { keyText: passA.slice(pos, strEnd), endIdx: strEnd };
    }
    const numOrIdent = allowPrivate
      ? passA.slice(pos).match(/^(?:#?[A-Za-z_$][\w$]*|\d+(?:\.\d+)?)/)
      : passA.slice(pos).match(/^(?:[A-Za-z_$][\w$]*|\d+(?:\.\d+)?)/);
    if (!numOrIdent) return null;
    return { keyText: numOrIdent[0], endIdx: pos + numOrIdent[0].length };
  };

  i = 0;
  while (i < passA.length) {
    const topClassDepth = classBodyDepths[classBodyDepths.length - 1];
    const inClassBodyDepth =
      Boolean(topClassDepth) &&
      curBraceDepth === topClassDepth.bD &&
      curParenDepth === topClassDepth.pD &&
      curBracketDepth === topClassDepth.brD;
    const inClassMemberScope =
      inClassBodyDepth && !classFieldInitActive[classFieldInitActive.length - 1];
    const inObjectLiteralScope =
      braceKindStack.length > 0 &&
      braceKindStack[braceKindStack.length - 1] === 'object' &&
      (lastEmitToken === '{' || lastEmitToken === ',');

    const sub = skipStringOrComment(passA, i, passARegexStarts);
    if (sub > i) {
      const isObjStringMethodStart =
        inObjectLiteralScope &&
        (passA[i] === "'" || passA[i] === '"') &&
        Boolean(tryParseMethodSignatureAfterName(sub, false)?.hasBrace);
      const isClassStringMemberStart =
        inClassMemberScope &&
        atPassBStmtBoundary &&
        (passA[i] === "'" || passA[i] === '"');
      if (!isObjStringMethodStart && !isClassStringMemberStart) {
        atPassBStmtBoundary = updateBoundaryForSkipped(passA, i, sub, atPassBStmtBoundary);
        if (passA[i] === "'" || passA[i] === '"' || passA[i] === '`') {
          updateLastEmitToken(passA[i]);
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          nextOpenBraceKind = null;
        } else if (passA[i] === '/' && passA[i + 1] === '*') {
          for (let k = i + 2; k < sub; k++) {
            if (passA[k] === '\n' || passA[k] === '\r') {
              lastEmitOnSameLine = false;
              break;
            }
          }
        } else if (passA[i] === '/' && passA[i + 1] !== '/') {
          updateLastEmitToken('regex');
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          nextOpenBraceKind = null;
        }
        if (passA[i] === '`') {
          const tpl = transpileTemplateLiteral(passA, i);
          passB += tpl.text;
          i = tpl.endIdx;
        } else {
          passB += passA.slice(i, sub);
          i = sub;
        }
        continue;
      }
    }

    // 1. Function declaration / expression: `[async] function [*][name][<T>](params)[: ReturnType] {`
    const fnHeadMatch = passA
      .slice(i)
      .match(/^(?:async\s+)?function(?:\s*\*\s*(?:[A-Za-z_$][\w$]*)?|(?:\s+[A-Za-z_$][\w$]*)?)\s*(?=[<(])/);
    if (fnHeadMatch && (i === 0 || !isIdentChar(passA[i - 1])) && !isPrevNonWsDot()) {
      const angleOrParen = i + fnHeadMatch[0].length;
      let openParen = angleOrParen;
      if (passA[angleOrParen] === '<') {
        const closeAngle = findMatchingAngle(passA, angleOrParen);
        openParen = closeAngle !== -1 ? skipWsAndInlineCommentsForward(passA, closeAngle + 1) : -1;
      }
      if (openParen !== -1 && passA[openParen] === '(') {
        const closeParen = findMatchingPair(passA, openParen, '(', ')');
        if (closeParen !== -1) {
          const fnIsExpr = isExprStartPrefix();
          const prefix = passA.slice(i, angleOrParen);
          const paramsInner = passA.slice(openParen + 1, closeParen);
          passB += `${prefix}(${stripParamAnnotations(paramsInner)})`;
          let after = closeParen + 1;
          const retColonIdx = skipWsAndInlineCommentsForward(passA, after);
          if (passA[retColonIdx] === ':') {
            after = skipTypeExpr(passA, retColonIdx + 1, new Set(['{']));
            passB += ' ';
          }
          const braceIdx = skipWsAndInlineCommentsForward(passA, after);
          if (braceIdx < passA.length && passA[braceIdx] === '{') {
            nextOpenBraceKind = fnIsExpr ? 'fn_expr' : 'block';
          }
          updateLastEmitToken(')');
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          atPassBStmtBoundary = false;
          i = after;
          continue;
        }
      }
    }

    // Strip `abstract` modifier before `class` (`[export] abstract class ...`)
    if (
      (i === 0 || !isIdentChar(passA[i - 1])) &&
      !isPrevNonWsDot() &&
      !inObjectLiteralScope &&
      !inClassMemberScope &&
      /^abstract(?=\s|\/\*)/.test(passA.slice(i))
    ) {
      const afterAbstract = skipWsAndInlineCommentsForward(passA, i + 8);
      if (/^class(?![A-Za-z0-9_$])/.test(passA.slice(afterAbstract))) {
        i = afterAbstract;
        continue;
      }
    }

    // 2. Class declaration / expression: `class [Name][<T>] [extends ...] [implements ...] {`
    if (
      passA.startsWith('class', i) &&
      (i === 0 || !isIdentChar(passA[i - 1])) &&
      !isIdentChar(passA[i + 5] || '') &&
      !isPrevNonWsDot() &&
      !inObjectLiteralScope &&
      !inClassMemberScope
    ) {
      const afterClassKw = skipWsAndInlineCommentsForward(passA, i + 5);
      let isActualClass = false;
      let j = afterClassKw;
      let head = passA.slice(i, afterClassKw);
      if (j < passA.length) {
        if (passA[j] === '{' || /^(?:extends|implements)(?![A-Za-z0-9_$])/.test(passA.slice(j))) {
          isActualClass = true;
        } else if (passA[j] === '<') {
          const closeAngle = findMatchingAngle(passA, j);
          if (closeAngle !== -1) {
            const afterAngle = skipWsAndInlineCommentsForward(passA, closeAngle + 1);
            if (
              afterAngle < passA.length &&
              (passA[afterAngle] === '{' ||
                /^(?:extends|implements)(?![A-Za-z0-9_$])/.test(passA.slice(afterAngle)))
            ) {
              isActualClass = true;
              if (
                afterAngle === closeAngle + 1 &&
                !/\s$/.test(head) &&
                /^extends(?![A-Za-z0-9_$])/.test(passA.slice(afterAngle))
              ) {
                head += ' ';
              }
              j = closeAngle + 1;
            }
          }
        } else {
          const nameMatch = passA.slice(j).match(/^[A-Za-z_$][\w$]*/);
          if (nameMatch) {
            const nameEnd = j + nameMatch[0].length;
            const afterName = skipWsAndInlineCommentsForward(passA, nameEnd);
            if (afterName < passA.length) {
              if (passA[afterName] === '{' || /^(?:extends|implements)(?![A-Za-z0-9_$])/.test(passA.slice(afterName))) {
                isActualClass = true;
                head += passA.slice(j, afterName);
                j = afterName;
              } else if (passA[afterName] === '<') {
                const closeAngle = findMatchingAngle(passA, afterName);
                if (closeAngle !== -1) {
                  const afterAngle = skipWsAndInlineCommentsForward(passA, closeAngle + 1);
                  if (
                    afterAngle < passA.length &&
                    (passA[afterAngle] === '{' ||
                      /^(?:extends|implements)(?![A-Za-z0-9_$])/.test(passA.slice(afterAngle)))
                  ) {
                    isActualClass = true;
                    head += nameMatch[0];
                    if (
                      afterAngle === closeAngle + 1 &&
                      /^extends(?![A-Za-z0-9_$])/.test(passA.slice(afterAngle))
                    ) {
                      head += ' ';
                    }
                    j = closeAngle + 1;
                  }
                }
              }
            }
          }
        }
      }

      if (isActualClass) {
        const clsIsExpr = isExprStartPrefix();
        const skipImplementsClause = () => {
          while (j < passA.length) {
            const implSub = skipStringOrComment(passA, j);
            if (implSub > j) {
              j = implSub;
              continue;
            }
            if (passA[j] === '<') {
              const closeImplAngle = findMatchingAngle(passA, j);
              if (closeImplAngle !== -1) {
                j = closeImplAngle + 1;
                continue;
              }
            }
            if (passA[j] === '{') break;
            j++;
          }
        };

        const extCheckIdx = skipWsAndInlineCommentsForward(passA, j);
        if (/^extends(?![A-Za-z0-9_$])/.test(passA.slice(extCheckIdx))) {
          head += passA.slice(j, extCheckIdx + 7);
          j = extCheckIdx + 7;
          let extendsExpr = '';
          let hPD = 0;
          let hBrD = 0;
          let pendingClassBodies = 0;
          let lastExtNonWsChar = '';
          const extStart = j;
          while (j < passA.length) {
            const subHead = skipStringOrComment(passA, j);
            if (subHead > j) {
              if (passA[j] === "'" || passA[j] === '"' || passA[j] === '`') {
                lastExtNonWsChar = passA[j];
              }
              extendsExpr += passA.slice(j, subHead);
              j = subHead;
              continue;
            }
            const hc = passA[j];
            if (hPD === 0 && hBrD === 0) {
              if (hc === '{') {
                if (pendingClassBodies > 0) {
                  const closeInnerBrace = findMatchingPair(passA, j, '{', '}');
                  if (closeInnerBrace !== -1) {
                    pendingClassBodies--;
                    extendsExpr += passA.slice(j, closeInnerBrace + 1);
                    lastExtNonWsChar = '}';
                    j = closeInnerBrace + 1;
                    continue;
                  }
                }
                break;
              }
              if (
                pendingClassBodies === 0 &&
                (j === extStart || !isIdentChar(passA[j - 1])) &&
                lastExtNonWsChar !== '.' &&
                /^implements(?![A-Za-z0-9_$])/.test(passA.slice(j))
              ) {
                skipImplementsClause();
                break;
              }
              if (
                (j === extStart || !isIdentChar(passA[j - 1])) &&
                lastExtNonWsChar !== '.' &&
                /^class(?![A-Za-z0-9_$])/.test(passA.slice(j))
              ) {
                pendingClassBodies++;
              }
              if (hc === '<') {
                const closeExtAngle = findMatchingAngle(passA, j);
                if (closeExtAngle !== -1 && isLikelyTypeArgList(passA.slice(j + 1, closeExtAngle))) {
                  j = closeExtAngle + 1;
                  continue;
                }
              }
            }
            if (hc === '(') hPD++;
            else if (hc === ')' && hPD > 0) hPD--;
            else if (hc === '[') hBrD++;
            else if (hc === ']' && hBrD > 0) hBrD--;
            if (!/\s/.test(hc)) lastExtNonWsChar = hc;
            extendsExpr += hc;
            j++;
          }
          head += stripTypeScriptFallback(extendsExpr, { isExpression: true });
        } else {
          while (j < passA.length) {
            const subHead = skipStringOrComment(passA, j);
            if (subHead > j) {
              head += passA.slice(j, subHead);
              j = subHead;
              continue;
            }
            const hc = passA[j];
            if (hc === '{') break;
            if (
              (j === afterClassKw || !isIdentChar(passA[j - 1])) &&
              /^implements(?![A-Za-z0-9_$])/.test(passA.slice(j))
            ) {
              skipImplementsClause();
              break;
            }
            head += hc;
            j++;
          }
        }
        if (j < passA.length && passA[j] === '{') {
          passB += head + '{';
          curBraceDepth++;
          classBodyDepths.push({ bD: curBraceDepth, pD: curParenDepth, brD: curBracketDepth });
          classFieldInitActive.push(false);
          braceKindStack.push(clsIsExpr ? 'class_expr' : 'class');
          nextOpenBraceKind = null;
          updateLastEmitToken('{');
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          atPassBStmtBoundary = true;
          i = j + 1;
          continue;
        }
        passB += head;
        nextOpenBraceKind = null;
        updateLastEmitToken('class');
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        atPassBStmtBoundary = false;
        i = j;
        continue;
      }
    }

    // 3. Class members (methods, constructor, fields) when directly inside a class body
    if (inClassMemberScope && atPassBStmtBoundary) {
      let cursor = i;
      let cleanedModifiers = '';
      let hasStrippedModifier = false;
      let hasDeclOrAbstract = false;

      // Consume optional class member modifiers (`public`, `private`, `protected`, `readonly`, `override`, `static`, `abstract`, `declare`, `accessor`)
      while (cursor < passA.length) {
        const modMatch = passA
          .slice(cursor)
          .match(/^(public|private|protected|readonly|override|static|abstract|declare|accessor)(?=\s|\/\*)/);
        if (!modMatch) break;
        const afterMod = skipWsAndInlineCommentsForward(passA, cursor + modMatch[1].length);
        if (afterMod >= passA.length || (passA[afterMod] !== '*' && !/[A-Za-z_$#['"\d]/.test(passA[afterMod]))) {
          break;
        }
        const modKw = modMatch[1];
        if (modKw === 'abstract' || modKw === 'declare') {
          hasDeclOrAbstract = true;
          hasStrippedModifier = true;
        } else if (modKw === 'static' || modKw === 'accessor') {
          cleanedModifiers += `${modKw} `;
        } else {
          hasStrippedModifier = true;
        }
        cursor = afterMod;
      }

      // Optional `async` / `get` / `set` and generator `*`
      let methodOrAccPrefix = '';
      const accOrAsyncMatch = passA.slice(cursor).match(/^(?:(async)(?=\s|\/[/*]|\*)|(get|set)(?=\s|\/[/*]))/);
      if (accOrAsyncMatch) {
        const kw = accOrAsyncMatch[1] || accOrAsyncMatch[2];
        const afterAcc = skipWsAndInlineCommentsForward(passA, cursor + kw.length);
        const crossedNewline = passA.slice(cursor + kw.length, afterAcc).includes('\n');
        const validNext =
          kw === 'async'
            ? passA[afterAcc] === '*' || /[A-Za-z_$#['"\d]/.test(passA[afterAcc])
            : /[A-Za-z_$#['"\d]/.test(passA[afterAcc]);
        if (afterAcc < passA.length && !(kw === 'async' && crossedNewline) && validNext) {
          methodOrAccPrefix += `${kw} `;
          cursor = afterAcc;
        }
      }
      if (passA[cursor] === '*') {
        methodOrAccPrefix += '*';
        cursor = skipWsAndInlineCommentsForward(passA, cursor + 1);
      }

      const parsedKey = parseMemberKey(cursor, true);
      if (parsedKey) {
        cursor = parsedKey.endIdx;
        const cleanHead = cleanedModifiers + methodOrAccPrefix + parsedKey.keyText;

        const sig = tryParseMethodSignatureAfterName(cursor, hasDeclOrAbstract);
        if (sig) {
          if (sig.isAbstractSemi) {
            atPassBStmtBoundary = true;
            i = sig.afterParen;
            continue;
          }
          if (sig.hasBrace) {
            const paramsInner = passA.slice(sig.afterGenerics + 1, sig.closeParen);
            passB += `${cleanHead}(${stripParamAnnotations(paramsInner)}) `;
            nextOpenBraceKind = 'block';
            lastClosedParenWasControl = false;
            updateLastEmitToken(')');
            lastEmitOnSameLine = true;
            lastColonWasTernary = false;
            atPassBStmtBoundary = false;
            i = sig.afterParen;
            continue;
          }
        }

        // Field declaration: `name[?!][: Type] [= val];`
        if (!methodOrAccPrefix) {
          let fieldTailIdx = skipWsAndInlineCommentsForward(passA, cursor);
          let hasOptionalOrDefinite = false;
          if (passA[fieldTailIdx] === '?' || passA[fieldTailIdx] === '!') {
            hasOptionalOrDefinite = true;
            fieldTailIdx = skipWsAndInlineCommentsForward(passA, fieldTailIdx + 1);
          }
          const hasColonType = passA[fieldTailIdx] === ':';
          const nextTailCh = fieldTailIdx < passA.length ? passA[fieldTailIdx] : '';
          const isFieldEndOrAssign =
            nextTailCh === ';' ||
            nextTailCh === '\n' ||
            nextTailCh === '\r' ||
            nextTailCh === '}' ||
            nextTailCh === '' ||
            (nextTailCh === '=' && passA[fieldTailIdx + 1] !== '>');

          if (hasDeclOrAbstract && (hasColonType || isFieldEndOrAssign)) {
            const semiOrNl = skipTypeExpr(passA, hasColonType ? fieldTailIdx + 1 : fieldTailIdx, new Set([';', '\n']));
            const consumedSemi = semiOrNl < passA.length && passA[semiOrNl] === ';';
            atPassBStmtBoundary = consumedSemi;
            i = consumedSemi ? semiOrNl + 1 : semiOrNl;
            continue;
          }
          if (hasColonType) {
            const typeEnd = skipTypeExpr(passA, fieldTailIdx + 1, new Set(['=', ';', '\n']));
            passB += cleanHead;
            if (passA[typeEnd] === '=') passB += ' ';
            nextOpenBraceKind = null;
            updateLastEmitToken('ident');
            lastEmitOnSameLine = true;
            lastColonWasTernary = false;
            atPassBStmtBoundary = false;
            i = typeEnd;
            continue;
          }
          if ((hasStrippedModifier || hasOptionalOrDefinite) && isFieldEndOrAssign) {
            passB += cleanHead;
            if (nextTailCh === '=') passB += ' ';
            nextOpenBraceKind = null;
            updateLastEmitToken('ident');
            lastEmitOnSameLine = true;
            lastColonWasTernary = false;
            atPassBStmtBoundary = false;
            i = fieldTailIdx;
            continue;
          }
        }
      }
    }

    // 3b. Object-literal shorthand methods: `[async] [*][get|set] name[<T>](params)[: ReturnType] {`
    if (inObjectLiteralScope) {
      let cursor = i;
      let cleanHead = '';
      const asyncMatch = passA.slice(cursor).match(/^async(?=\s|\/[/*]|\*)/);
      if (asyncMatch) {
        const afterAsync = skipWsAndInlineCommentsForward(passA, cursor + asyncMatch[0].length);
        const crossedNewline = passA.slice(cursor + asyncMatch[0].length, afterAsync).includes('\n');
        if (
          afterAsync < passA.length &&
          !crossedNewline &&
          (passA[afterAsync] === '*' || /[A-Za-z_$['"\d]/.test(passA[afterAsync]))
        ) {
          cleanHead += 'async ';
          cursor = afterAsync;
        }
      } else {
        const accMatch = passA.slice(cursor).match(/^(get|set)(?=\s|\/[/*])/);
        if (accMatch) {
          const afterAcc = skipWsAndInlineCommentsForward(passA, cursor + accMatch[0].length);
          if (afterAcc < passA.length && /[A-Za-z_$['"\d]/.test(passA[afterAcc])) {
            cleanHead += `${accMatch[1]} `;
            cursor = afterAcc;
          }
        }
      }
      if (passA[cursor] === '*') {
        cleanHead += '*';
        cursor = skipWsAndInlineCommentsForward(passA, cursor + 1);
      }

      const parsedKey = parseMemberKey(cursor, false);
      if (parsedKey) {
        const sig = tryParseMethodSignatureAfterName(parsedKey.endIdx, false);
        if (sig && sig.hasBrace) {
          const paramsInner = passA.slice(sig.afterGenerics + 1, sig.closeParen);
          passB += `${cleanHead}${parsedKey.keyText}(${stripParamAnnotations(paramsInner)}) `;
          nextOpenBraceKind = 'block';
          lastClosedParenWasControl = false;
          updateLastEmitToken(')');
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          atPassBStmtBoundary = false;
          i = sig.afterParen;
          continue;
        }
      }
    }

    if (sub > i) {
      atPassBStmtBoundary = updateBoundaryForSkipped(passA, i, sub, atPassBStmtBoundary);
      if (passA[i] === "'" || passA[i] === '"' || passA[i] === '`') {
        updateLastEmitToken(passA[i]);
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        nextOpenBraceKind = null;
      } else if (passA[i] === '/' && passA[i + 1] === '*') {
        for (let k = i + 2; k < sub; k++) {
          if (passA[k] === '\n' || passA[k] === '\r') {
            lastEmitOnSameLine = false;
            break;
          }
        }
      } else if (passA[i] === '/' && passA[i + 1] !== '/') {
        updateLastEmitToken('regex');
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        nextOpenBraceKind = null;
      }
      if (passA[i] === '`') {
        const tpl = transpileTemplateLiteral(passA, i);
        passB += tpl.text;
        i = tpl.endIdx;
      } else {
        passB += passA.slice(i, sub);
        i = sub;
      }
      continue;
    }

    // 4. Generic arrow function: `<T,>(params)[: ReturnType] =>` or `<T extends Foo>(params) =>`
    if (passA[i] === '<' && (i === 0 || /[\s=(,:;\[{]/.test(passA[i - 1]) || passA.slice(Math.max(0, i - 6), i).endsWith('=>'))) {
      const closeAngle = findMatchingAngle(passA, i);
      if (closeAngle !== -1 && isLikelyTypeArgList(passA.slice(i + 1, closeAngle))) {
        let afterAngle = closeAngle + 1;
        while (afterAngle < passA.length && /\s/.test(passA[afterAngle])) afterAngle++;
        if (passA[afterAngle] === '(') {
          const closeParen = findMatchingPair(passA, afterAngle, '(', ')');
          if (closeParen !== -1) {
            let checkIdx = closeParen + 1;
            const afterParenIdx = skipWsAndInlineCommentsForward(passA, checkIdx);
            const hasRetType = passA[afterParenIdx] === ':';
            if (hasRetType) {
              checkIdx = skipTypeExpr(passA, afterParenIdx + 1, new Set(['=>', ';', '\n']));
            }
            const arrowIdx = skipWsAndInlineCommentsForward(passA, checkIdx);
            if (passA.slice(arrowIdx, arrowIdx + 2) === '=>') {
              const paramsInner = passA.slice(afterAngle + 1, closeParen);
              passB += `(${stripParamAnnotations(paramsInner)})`;
              if (hasRetType) passB += ' ';
              lastClosedParenWasControl = false;
              nextOpenBraceKind = null;
              updateLastEmitToken(')');
              lastEmitOnSameLine = true;
              lastColonWasTernary = false;
              atPassBStmtBoundary = false;
              i = hasRetType ? checkIdx : closeParen + 1;
              continue;
            }
          }
        }
      }
    }

    // 5. Call-site / instantiation / tagged-template generics: `ident<Type>(...)`, `tag<Type>\`...\``, `expr[key]<Type>(...)`, `expr()<Type>(...)`, or `new Ident<Type>(...)`
    if (
      passA[i] === '<' &&
      i > 0 &&
      (isIdentChar(passA[i - 1]) || passA[i - 1] === ']' || (passA[i - 1] === ')' && !lastClosedParenWasControl))
    ) {
      let allowCallGeneric = true;
      if (isIdentChar(passA[i - 1])) {
        let identStart = i - 1;
        while (identStart > 0 && isIdentChar(passA[identStart - 1])) identStart--;
        const prevIdent = passA.slice(identStart, i);
        allowCallGeneric = !CONTROL_KEYWORDS.has(prevIdent);
      }
      if (allowCallGeneric) {
        const closeAngle = findMatchingAngle(passA, i);
        if (closeAngle !== -1 && isLikelyTypeArgList(passA.slice(i + 1, closeAngle))) {
          const afterAngle = skipWsAndInlineCommentsForward(passA, closeAngle + 1);
          if (passA[afterAngle] === '(' || passA[afterAngle] === '`') {
            atPassBStmtBoundary = false;
            i = closeAngle + 1;
            continue;
          }
        }
      }
    }

    // 6. Arrow function or standalone paren param list: `(params)[: ReturnType] =>`
    if (passA[i] === '(') {
      const closeParen = findMatchingPair(passA, i, '(', ')');
      if (closeParen !== -1) {
        const paramsInner = passA.slice(i + 1, closeParen);
        if (isValidArrowParamList(paramsInner)) {
          const afterParenIdx = skipWsAndInlineCommentsForward(passA, closeParen + 1);
          if (passA[afterParenIdx] === ':') {
            const typeStart = afterParenIdx + 1;
            const typeEnd = skipTypeExpr(passA, typeStart, new Set(['=>', ';', '\n']));
            const arrowIdx = skipWsAndInlineCommentsForward(passA, typeEnd);
            if (passA.slice(arrowIdx, arrowIdx + 2) === '=>') {
              let openTernariesAtDepth = 0;
              for (let t = activeTernaryDepths.length - 1; t >= 0; t--) {
                const entry = activeTernaryDepths[t];
                if (entry.bD === curBraceDepth && entry.pD === curParenDepth && entry.brD === curBracketDepth) {
                  openTernariesAtDepth++;
                } else {
                  break;
                }
              }
              const isTernaryFalsyDelimiter =
                openTernariesAtDepth > 0 &&
                (!isPlausibleReturnTypeSlice(passA.slice(typeStart, typeEnd)) ||
                  !hasBalancingTernaryColon(passA, arrowIdx, openTernariesAtDepth));
              if (!isTernaryFalsyDelimiter) {
                passB += `(${stripParamAnnotations(paramsInner)}) `;
                lastClosedParenWasControl = false;
                nextOpenBraceKind = null;
                updateLastEmitToken(')');
                lastEmitOnSameLine = true;
                lastColonWasTernary = false;
                atPassBStmtBoundary = false;
                i = typeEnd;
                continue;
              }
            }
          } else if (passA.slice(afterParenIdx, afterParenIdx + 2) === '=>') {
            passB += `(${stripParamAnnotations(paramsInner)})`;
            lastClosedParenWasControl = false;
            nextOpenBraceKind = null;
            updateLastEmitToken(')');
            lastEmitOnSameLine = true;
            lastColonWasTernary = false;
            atPassBStmtBoundary = false;
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 6b. `catch (binding: Type) { ... }`
    if (!inClassMemberScope) {
      const catchMatch = passA.slice(i).match(/^catch\s*\(/);
      if (catchMatch && (i === 0 || !isIdentChar(passA[i - 1])) && !isPrevNonWsDot()) {
        const openParen = i + catchMatch[0].length - 1;
        const closeParen = findMatchingPair(passA, openParen, '(', ')');
        if (closeParen !== -1) {
          const afterClose = skipWsAndInlineCommentsForward(passA, closeParen + 1);
          if (afterClose < passA.length && passA[afterClose] === '{') {
            const inner = passA.slice(openParen + 1, closeParen);
            passB += `catch (${stripParamAnnotations(inner)}) `;
            lastClosedParenWasControl = true;
            nextOpenBraceKind = 'block';
            updateLastEmitToken(')');
            lastEmitOnSameLine = true;
            lastColonWasTernary = false;
            atPassBStmtBoundary = false;
            i = afterClose;
            continue;
          }
        }
      }
    }

    // Preserve `export { foo as bar }` clauses so Rule 8 does not strip `as bar` before export lowering
    if (curBraceDepth === 0 && curParenDepth === 0 && curBracketDepth === 0 && atPassBStmtBoundary) {
      const expBraceMatch = passA.slice(i).match(/^export\s*(?=\{)/);
      if (expBraceMatch) {
        const openBraceIdx = i + expBraceMatch[0].length;
        const closeBraceIdx = findMatchingPair(passA, openBraceIdx, '{', '}');
        if (closeBraceIdx !== -1) {
          passB += passA.slice(i, closeBraceIdx + 1);
          nextOpenBraceKind = null;
          updateLastEmitToken('}');
          lastEmitOnSameLine = true;
          lastColonWasTernary = false;
          atPassBStmtBoundary = false;
          i = closeBraceIdx + 1;
          continue;
        }
      }
    }

    // 7. Variable declaration type annotation across single or multi-declarator lists (`const`/`let`/`var`)
    const varKwMatch = passA.slice(i).match(/^(const|let|var)\s+/);
    if (
      varKwMatch &&
      (i === 0 || !isIdentChar(passA[i - 1])) &&
      !isPrevNonWsDot() &&
      !inObjectLiteralScope &&
      !inClassMemberScope
    ) {
      const afterKw = i + varKwMatch[0].length;
      if (afterKw < passA.length && /[A-Za-z_${[]/.test(passA[afterKw])) {
        passB += `${varKwMatch[1]} `;
        activeVarDecls.push({ bD: curBraceDepth, pD: curParenDepth, brD: curBracketDepth, expectingBinding: true });
        nextOpenBraceKind = null;
        updateLastEmitToken(varKwMatch[1]);
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        atPassBStmtBoundary = false;
        i = afterKw;
        continue;
      }
    }

    const activeVarTop = activeVarDecls[activeVarDecls.length - 1];
    if (
      activeVarTop &&
      activeVarTop.expectingBinding &&
      curBraceDepth === activeVarTop.bD &&
      curParenDepth === activeVarTop.pD &&
      curBracketDepth === activeVarTop.brD
    ) {
      if (/\s/.test(passA[i])) {
        if (passA[i] === '\n' || passA[i] === '\r') {
          lastEmitOnSameLine = false;
          atPassBStmtBoundary = true;
        }
        passB += passA[i];
        i++;
        continue;
      }
      const varIdentTypeMatch = passA.slice(i).match(/^([A-Za-z_$][\w$]*)\s*!?\s*:\s*/);
      if (varIdentTypeMatch) {
        const typeEnd = skipTypeExpr(passA, i + varIdentTypeMatch[0].length, new Set(['=', ',', ';', '\n']));
        passB += `${varIdentTypeMatch[1]} `;
        activeVarTop.expectingBinding = false;
        nextOpenBraceKind = null;
        updateLastEmitToken('ident');
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        atPassBStmtBoundary = false;
        i = typeEnd;
        continue;
      }
      const varIdentMatch = passA.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (varIdentMatch) {
        passB += varIdentMatch[0];
        activeVarTop.expectingBinding = false;
        nextOpenBraceKind = null;
        updateLastEmitToken('ident');
        lastEmitOnSameLine = true;
        lastColonWasTernary = false;
        atPassBStmtBoundary = false;
        i += varIdentMatch[0].length;
        continue;
      }
    }

    // 8. `as Type` / `satisfies Type`
    const asMatch = passA.slice(i).match(/^(as|satisfies)(?=\s|\/[/*])/);
    if (
      asMatch &&
      (i === 0 || !isIdentChar(passA[i - 1])) &&
      !isPrevNonWsDot() &&
      !inObjectLiteralScope &&
      isPostfixNonNullPosition()
    ) {
      const afterAsIdx = skipWsAndInlineCommentsForward(passA, i + asMatch[1].length);
      const nextCh = passA[afterAsIdx] || '';
      const nextWord = passA.slice(afterAsIdx);
      const isPlausibleTypeStart =
        /[A-Za-z_$0-9{([\'"`]/.test(nextCh) ||
        (nextCh === '-' && /[0-9]/.test(passA[afterAsIdx + 1] || '')) ||
        (nextCh === '<' && isGenericFnTypeStart(passA, afterAsIdx));
      if (isPlausibleTypeStart && !/^(?:of|in|instanceof)(?![A-Za-z0-9_$])/.test(nextWord)) {
        const typeEnd = skipTypeExpr(passA, afterAsIdx, new Set([',', ';', ')', ']', '}', ':']), true);
        atPassBStmtBoundary = false;
        i = typeEnd;
        continue;
      }
    }

    // 9. Postfix non-null assertion `!` (`expr!`, preserving `!=`, `!==`, and prefix `!expr`)
    if (passA[i] === '!' && passA[i + 1] !== '=' && isPostfixNonNullPosition()) {
      atPassBStmtBoundary = false;
      i++;
      continue;
    }

    const pruneDepthTrackers = () => {
      while (activeTernaryDepths.length > 0) {
        const top = activeTernaryDepths[activeTernaryDepths.length - 1];
        if (top.bD > curBraceDepth || top.pD > curParenDepth || top.brD > curBracketDepth) {
          activeTernaryDepths.pop();
        } else {
          break;
        }
      }
      while (activeVarDecls.length > 0) {
        const top = activeVarDecls[activeVarDecls.length - 1];
        if (top.bD > curBraceDepth || top.pD > curParenDepth || top.brD > curBracketDepth) {
          activeVarDecls.pop();
        } else {
          break;
        }
      }
    };

    const ch = passA[i];
    if (ch === '=' && passA[i + 1] === '>') {
      passB += '=>';
      nextOpenBraceKind = null;
      updateLastEmitToken('=>');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      i += 2;
      continue;
    }
    if (ch === '.' && passA[i + 1] === '.' && passA[i + 2] === '.') {
      passB += '...';
      nextOpenBraceKind = null;
      updateLastEmitToken('...');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      i += 3;
      continue;
    }
    if (
      (ch === '&' && passA[i + 1] === '&') ||
      (ch === '|' && passA[i + 1] === '|') ||
      (ch === '+' && passA[i + 1] === '+') ||
      (ch === '-' && passA[i + 1] === '-')
    ) {
      const tok = passA.slice(i, i + 2);
      passB += tok;
      nextOpenBraceKind = null;
      updateLastEmitToken(tok);
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      i += 2;
      continue;
    }

    if (ch === '=') {
      nextOpenBraceKind = null;
      updateLastEmitToken('=');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      if (
        inClassBodyDepth &&
        passA[i + 1] !== '=' &&
        !['+', '-', '*', '/', '%', '&', '|', '^', '!', '<', '>', '=', '&&', '||', '??', '++', '--'].includes(
          prevEmitToken
        )
      ) {
        classFieldInitActive[classFieldInitActive.length - 1] = true;
      }
    } else if (ch === '{') {
      braceKindStack.push(classifyOpenBrace());
      curBraceDepth++;
      nextOpenBraceKind = null;
      updateLastEmitToken('{');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = true;
    } else if (ch === '}' && curBraceDepth > 0) {
      if (
        topClassDepth &&
        curBraceDepth === topClassDepth.bD &&
        curParenDepth === topClassDepth.pD &&
        curBracketDepth === topClassDepth.brD
      ) {
        classBodyDepths.pop();
        classFieldInitActive.pop();
      }
      if (braceKindStack.length > 0) {
        lastClosedBraceKind = braceKindStack.pop()!;
      } else {
        lastClosedBraceKind = null;
      }
      curBraceDepth--;
      pruneDepthTrackers();
      nextOpenBraceKind = null;
      updateLastEmitToken('}');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = true;
      const topVar = activeVarDecls[activeVarDecls.length - 1];
      if (
        topVar &&
        topVar.expectingBinding &&
        curBraceDepth === topVar.bD &&
        curParenDepth === topVar.pD &&
        curBracketDepth === topVar.brD
      ) {
        passB += '}';
        i++;
        const colonAfter = passA.slice(i).match(/^\s*!?\s*:\s*/);
        if (colonAfter) {
          i = skipTypeExpr(passA, i + colonAfter[0].length, new Set(['=', ',', ';', '\n']));
          passB += ' ';
        }
        topVar.expectingBinding = false;
        atPassBStmtBoundary = false;
        continue;
      }
    } else if (ch === '(') {
      parenIsControlStack.push(isControlParenPrefix());
      curParenDepth++;
      nextOpenBraceKind = null;
      updateLastEmitToken('(');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
    } else if (ch === ')' && curParenDepth > 0) {
      lastClosedParenWasControl = parenIsControlStack.length > 0 ? Boolean(parenIsControlStack.pop()) : false;
      curParenDepth--;
      pruneDepthTrackers();
      nextOpenBraceKind = null;
      updateLastEmitToken(')');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
    } else if (ch === '[') {
      curBracketDepth++;
      nextOpenBraceKind = null;
      updateLastEmitToken('[');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
    } else if (ch === ']' && curBracketDepth > 0) {
      curBracketDepth--;
      pruneDepthTrackers();
      nextOpenBraceKind = null;
      updateLastEmitToken(']');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      const topVar = activeVarDecls[activeVarDecls.length - 1];
      if (
        topVar &&
        topVar.expectingBinding &&
        curBraceDepth === topVar.bD &&
        curParenDepth === topVar.pD &&
        curBracketDepth === topVar.brD
      ) {
        passB += ']';
        i++;
        const colonAfter = passA.slice(i).match(/^\s*!?\s*:\s*/);
        if (colonAfter) {
          i = skipTypeExpr(passA, i + colonAfter[0].length, new Set(['=', ',', ';', '\n']));
          passB += ' ';
        }
        topVar.expectingBinding = false;
        continue;
      }
    } else if (ch === ',') {
      nextOpenBraceKind = null;
      updateLastEmitToken(',');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      const topVar = activeVarDecls[activeVarDecls.length - 1];
      if (
        topVar &&
        !topVar.expectingBinding &&
        curBraceDepth === topVar.bD &&
        curParenDepth === topVar.pD &&
        curBracketDepth === topVar.brD
      ) {
        topVar.expectingBinding = true;
      }
    } else if (ch === '?') {
      nextOpenBraceKind = null;
      lastColonWasTernary = false;
      atPassBStmtBoundary = false;
      if (passA[i + 1] === '?') {
        passB += '??';
        updateLastEmitToken('??');
        lastEmitOnSameLine = true;
        i += 2;
        continue;
      }
      updateLastEmitToken('?');
      lastEmitOnSameLine = true;
      if (!(passA[i + 1] === '.' && !/[0-9]/.test(passA[i + 2] || ''))) {
        activeTernaryDepths.push({ bD: curBraceDepth, pD: curParenDepth, brD: curBracketDepth });
      }
    } else if (ch === ':') {
      nextOpenBraceKind = null;
      updateLastEmitToken(':');
      lastEmitOnSameLine = true;
      atPassBStmtBoundary = false;
      const top = activeTernaryDepths[activeTernaryDepths.length - 1];
      if (top && top.bD === curBraceDepth && top.pD === curParenDepth && top.brD === curBracketDepth) {
        activeTernaryDepths.pop();
        lastColonWasTernary = true;
      } else {
        lastColonWasTernary = false;
      }
    } else if (ch === ';') {
      nextOpenBraceKind = null;
      updateLastEmitToken(';');
      lastEmitOnSameLine = true;
      lastColonWasTernary = false;
      atPassBStmtBoundary = true;
      if (inClassBodyDepth && classFieldInitActive.length > 0) {
        classFieldInitActive[classFieldInitActive.length - 1] = false;
      }
      while (activeTernaryDepths.length > 0) {
        const top = activeTernaryDepths[activeTernaryDepths.length - 1];
        if (top.bD >= curBraceDepth && top.pD >= curParenDepth && top.brD >= curBracketDepth) {
          activeTernaryDepths.pop();
        } else {
          break;
        }
      }
      const topVar = activeVarDecls[activeVarDecls.length - 1];
      if (
        topVar &&
        curBraceDepth === topVar.bD &&
        curParenDepth === topVar.pD &&
        curBracketDepth === topVar.brD
      ) {
        activeVarDecls.pop();
      }
    } else if (ch === '\n' || ch === '\r') {
      lastEmitOnSameLine = false;
      atPassBStmtBoundary = true;
      if (ch === '\n') {
        if (inClassBodyDepth && classFieldInitActive[classFieldInitActive.length - 1]) {
          let hasOpenTernaryAtDepth = false;
          for (let t = activeTernaryDepths.length - 1; t >= 0; t--) {
            const entry = activeTernaryDepths[t];
            if (entry.bD === curBraceDepth && entry.pD === curParenDepth && entry.brD === curBracketDepth) {
              hasOpenTernaryAtDepth = true;
              break;
            }
            if (entry.bD < curBraceDepth || entry.pD < curParenDepth || entry.brD < curBracketDepth) {
              break;
            }
          }
          if (!hasOpenTernaryAtDepth && !CLASS_FIELD_CONT_PREV_TOKENS.has(lastEmitToken)) {
            const afterNlIdx = skipWsAndInlineCommentsForward(passA, i + 1);
            const nextCh = passA[afterNlIdx] || '';
            const nextTwo = passA.slice(afterNlIdx, afterNlIdx + 2);
            const continuesOnNextLine =
              nextCh === '.' ||
              nextCh === '?' ||
              nextCh === ':' ||
              nextCh === '+' ||
              nextCh === '-' ||
              nextCh === '*' ||
              nextCh === '/' ||
              nextCh === '%' ||
              nextCh === '^' ||
              nextCh === '&' ||
              nextCh === '|' ||
              nextCh === '<' ||
              nextCh === '>' ||
              nextCh === '=' ||
              nextCh === '(' ||
              nextCh === '[' ||
              nextCh === '`' ||
              nextTwo === '!=' ||
              /^(?:in|instanceof)(?![A-Za-z0-9_$])/.test(passA.slice(afterNlIdx));
            if (!continuesOnNextLine) {
              classFieldInitActive[classFieldInitActive.length - 1] = false;
            }
          }
        }
        const topVar = activeVarDecls[activeVarDecls.length - 1];
        if (
          topVar &&
          !topVar.expectingBinding &&
          curBraceDepth === topVar.bD &&
          curParenDepth === topVar.pD &&
          curBracketDepth === topVar.brD
        ) {
          const lastLineChar = getLastCodeCharOnCurrentLine();
          const afterNl = passA.slice(i + 1).trimStart();
          const continuesVarDecl =
            afterNl.startsWith(',') ||
            ['=', ',', '+', '-', '*', '/', '%', '^', '&', '|', '?', ':', '(', '[', '{'].includes(lastLineChar) ||
            /^(?:[+\-*/%^&|?:.]|\?\.)/.test(afterNl);
          if (!continuesVarDecl) {
            activeVarDecls.pop();
          }
        }
      }
    } else if (!/\s/.test(ch)) {
      nextOpenBraceKind = null;
      lastColonWasTernary = false;
      lastEmitOnSameLine = true;
      atPassBStmtBoundary = false;
      if (/[A-Za-z_$]/.test(ch)) {
        if (i === 0 || !isIdentChar(passA[i - 1])) {
          let wEnd = i + 1;
          while (wEnd < passA.length && isIdentChar(passA[wEnd])) wEnd++;
          const word = passA.slice(i, wEnd);
          updateLastEmitToken(lastEmitToken === '.' ? '.' + word : word);
        }
      } else {
        updateLastEmitToken(ch);
      }
    }

    passB += ch;
    i++;
  }

  return passB;
}

export function lowerEsmExportsToCjs(jsCode: string): string {
  const namedExports: Array<{ exportName: string; localName: string }> = [];
  let defaultExportLocal: string | null = null;
  const jsRegexStarts = getRegexStartPositions(jsCode);

  let out = '';
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let atStmtBoundary = true;

  while (i < jsCode.length) {
    const next = skipStringOrComment(jsCode, i, jsRegexStarts);
    if (next > i) {
      atStmtBoundary = updateBoundaryForSkipped(jsCode, i, next, atStmtBoundary);
      out += jsCode.slice(i, next);
      i = next;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmtBoundary) {
      const rest = jsCode.slice(i);

      const defAnonFn = rest.match(/^export\s+default\s+(async\s+)?function(\s*\*)?\s*\(/);
      if (defAnonFn) {
        out += `exports.default = ${defAnonFn[1] || ''}function${defAnonFn[2] || ''}(`;
        atStmtBoundary = false;
        i += defAnonFn[0].length;
        continue;
      }
      const defNamedFn = rest.match(/^export\s+default\s+(async\s+)?function(\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/);
      if (defNamedFn) {
        const starPart = defNamedFn[2].includes('*') ? '*' : '';
        defaultExportLocal = defNamedFn[3];
        out += `${defNamedFn[1] || ''}function${starPart} ${defNamedFn[3]}`;
        atStmtBoundary = false;
        i += defNamedFn[0].length;
        continue;
      }
      const defNamedCls = rest.match(/^export\s+default\s+class\s+([A-Za-z_$][\w$]*)/);
      if (defNamedCls && !/^(?:extends|implements)$/.test(defNamedCls[1])) {
        defaultExportLocal = defNamedCls[1];
        out += `class ${defNamedCls[1]}`;
        atStmtBoundary = false;
        i += defNamedCls[0].length;
        continue;
      }
      const defExpr = rest.match(/^export\s+default\s+/);
      if (defExpr) {
        out += 'exports.default = ';
        atStmtBoundary = false;
        i += defExpr[0].length;
        continue;
      }

      const expFn = rest.match(/^export\s+(async\s+)?function(\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/);
      if (expFn) {
        const starPart = expFn[2].includes('*') ? '*' : '';
        const fnName = expFn[3];
        namedExports.push({ exportName: fnName, localName: fnName });
        out += `${expFn[1] || ''}function${starPart} ${fnName}`;
        atStmtBoundary = false;
        i += expFn[0].length;
        continue;
      }

      const expCls = rest.match(/^export\s+class\s+([A-Za-z_$][\w$]*)/);
      if (expCls) {
        namedExports.push({ exportName: expCls[1], localName: expCls[1] });
        out += `class ${expCls[1]}`;
        atStmtBoundary = false;
        i += expCls[0].length;
        continue;
      }

      const expVar = rest.match(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/);
      if (expVar) {
        namedExports.push({ exportName: expVar[2], localName: expVar[2] });
        out += `${expVar[1]} ${expVar[2]}`;
        atStmtBoundary = false;
        i += expVar[0].length;
        continue;
      }

      const expDestruct = rest.match(/^export\s+(const|let|var)\s+\{([^}]+)\}/);
      if (expDestruct) {
        const parts = expDestruct[2].split(',').map((s) => s.trim()).filter(Boolean);
        for (const p of parts) {
          const colonIdx = p.indexOf(':');
          const localName = (colonIdx >= 0 ? p.slice(colonIdx + 1) : p).split('=')[0].trim();
          if (/^[A-Za-z_$][\w$]*$/.test(localName)) {
            namedExports.push({ exportName: localName, localName });
          }
        }
        out += `${expDestruct[1]} {${expDestruct[2]}}`;
        atStmtBoundary = false;
        i += expDestruct[0].length;
        continue;
      }

      const expList = rest.match(/^export\s+\{([^}]+)\}\s*;?/);
      if (expList) {
        const items = expList[1].split(',').map((s) => s.trim()).filter(Boolean);
        for (const item of items) {
          if (/^type\s+[A-Za-z_$][\w$]*/.test(item)) {
            continue;
          }
          const asParts = item.split(/\s+as\s+/);
          const localName = asParts[0].trim();
          const exportName = (asParts[1] || asParts[0]).trim();
          if (/^[A-Za-z_$][\w$]*$/.test(localName) && /^[A-Za-z_$][\w$]*$/.test(exportName)) {
            namedExports.push({ exportName, localName });
          }
        }
        atStmtBoundary = expList[0].trimEnd().endsWith(';');
        i += expList[0].length;
        continue;
      }
    }

    const ch = jsCode[i];
    if (ch === '{') { braceDepth++; atStmtBoundary = true; }
    else if (ch === '}') { if (braceDepth > 0) braceDepth--; atStmtBoundary = true; }
    else if (ch === '(') { parenDepth++; atStmtBoundary = false; }
    else if (ch === ')') { if (parenDepth > 0) parenDepth--; atStmtBoundary = false; }
    else if (ch === '[') { bracketDepth++; atStmtBoundary = false; }
    else if (ch === ']') { if (bracketDepth > 0) bracketDepth--; atStmtBoundary = false; }
    else if (ch === ';' || ch === '\n' || ch === '\r') { atStmtBoundary = true; }
    else if (ch !== ' ' && ch !== '\t') { atStmtBoundary = false; }

    out += ch;
    i++;
  }

  const tailExports: string[] = [];
  for (const exp of namedExports) {
    tailExports.push(`exports.${exp.exportName} = ${exp.localName};`);
  }
  if (defaultExportLocal) {
    tailExports.push(`exports.default = ${defaultExportLocal};`);
  }
  if (tailExports.length > 0) {
    out = `${out}\n${tailExports.join('\n')}`;
  }
  return out;
}

export function assertNoUnstrippedTsOrEsm(code: string): void {
  const codeRegexStarts = getRegexStartPositions(code);
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let atStmtBoundary = true;
  while (i < code.length) {
    const next = skipStringOrComment(code, i, codeRegexStarts);
    if (next > i) {
      atStmtBoundary = updateBoundaryForSkipped(code, i, next, atStmtBoundary);
      i = next;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmtBoundary) {
      const rest = code.slice(i);
      if (/^export\s+(?:default\b|async\b|function\b|class\b|const\b|let\b|var\b|interface\b|type\b|\{)/.test(rest)) {
        throw new Error('Skill transpilation failed: unlowered ESM export syntax remained.');
      }
      if (/^(?:interface\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*(?:extends\s+[^{]+)?\{|type\s+[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*=)/.test(rest)) {
        throw new Error('Skill transpilation failed: unstripped TypeScript declaration remained.');
      }
    }
    const ch = code[i];
    if (ch === '{') { braceDepth++; atStmtBoundary = true; }
    else if (ch === '}') { if (braceDepth > 0) braceDepth--; atStmtBoundary = true; }
    else if (ch === '(') { parenDepth++; atStmtBoundary = false; }
    else if (ch === ')') { if (parenDepth > 0) parenDepth--; atStmtBoundary = false; }
    else if (ch === '[') { bracketDepth++; atStmtBoundary = false; }
    else if (ch === ']') { if (bracketDepth > 0) bracketDepth--; atStmtBoundary = false; }
    else if (ch === ';' || ch === '\n' || ch === '\r') { atStmtBoundary = true; }
    else if (ch !== ' ' && ch !== '\t') { atStmtBoundary = false; }
    i++;
  }
}

/**
 * Transpiles TypeScript and ESM `export` syntax into QuickJS-compatible CommonJS JavaScript
 * without requiring the `typescript` devDependency at runtime.
 */
export function transpileSkillCode(code: string, options?: { forceFallback?: boolean }): string {
  if (!code || typeof code !== 'string') return '';

  let stripped = '';
  const stripFn = options?.forceFallback ? undefined : (nodeModule as any)?.stripTypeScriptTypes;
  let usedNodeStrip = false;
  if (typeof stripFn === 'function') {
    try {
      stripped = stripFn(code, { mode: 'transform' });
      usedNodeStrip = true;
    } catch {
      try {
        stripped = stripFn(code, { mode: 'strip' });
        usedNodeStrip = true;
      } catch {
        usedNodeStrip = false;
      }
    }
  }

  if (!usedNodeStrip) {
    stripped = stripTypeScriptFallback(code);
  }

  const lowered = lowerEsmExportsToCjs(stripped);
  assertNoUnstrippedTsOrEsm(lowered);
  return lowered;
}
