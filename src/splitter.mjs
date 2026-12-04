// SQL tokenizer and statement splitter, written from the "Lexical Structure"
// chapter of the PostgreSQL documentation (identifiers, quoted identifiers,
// string constants, escape strings, dollar quoting, comments, operators).
//
// Token types:
//   word    unquoted identifier or keyword; value folded to lower case
//   qident  double-quoted identifier; value with "" unescaped, case kept
//   string  single-quoted or E'' constant; value decoded; adjacent
//           constants separated by a newline are joined
//   dollar  dollar-quoted constant; value is the body, tag in .tag
//   number  numeric constant (raw text)
//   param   positional parameter such as $1
//   op      operator characters
//   punct   ( ) [ ] , ; . : ::
//
// Every token carries line and column (1-based, UTF-16 code units) and the
// start/end offsets into the newline-normalised text.
//
// Statement splitting: `;` ends a statement only outside literals, outside
// parentheses and outside a CREATE FUNCTION/PROCEDURE `BEGIN ATOMIC ... END`
// body. A `DO $$ ... $$` block is one statement because its body is a single
// dollar-quoted (or quoted) token. A final statement without `;` is kept and
// marked `terminated: false`; one left inside an open parenthesis or
// BEGIN ATOMIC is marked `balanced: false` so callers can refuse it.

export class SqlLexError extends Error {
  constructor(reason, line, column) {
    super(`${reason} at line ${line}, column ${column}`);
    this.name = 'SqlLexError';
    this.reason = reason;
    this.line = line;
    this.column = column;
  }
}

const IDENT_START = /[A-Za-z_\u0080-\uffff]/;
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const NUMBER = /(?:0[xX][0-9A-Fa-f_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.(?:\d[\d_]*)?)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/y;
const OP_CHARS = '+-*/<>=~!@#%^&|`?';
const PUNCT = '()[],;';

function foldCase(s) {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Normalise CRLF and CR to LF so line numbers agree on every OS. */
export function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

export function tokenize(input) {
  const text = normalizeNewlines(input);
  const n = text.length;
  const tokens = [];
  // Line start offsets for line/column lookup.
  const lineStarts = [0];
  for (let k = 0; k < n; k++) if (text.charCodeAt(k) === 10) lineStarts.push(k + 1);
  const pos = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - lineStarts[lo] + 1 };
  };
  const fail = (reason, offset) => {
    const p = pos(offset);
    throw new SqlLexError(reason, p.line, p.column);
  };
  const push = (type, value, start, end, extra) => {
    const p = pos(start);
    tokens.push({ type, value, start, end, line: p.line, column: p.column, ...extra });
  };

  // Reads one quoted string body starting at the opening quote `q`.
  // Returns [value, offsetAfterClosingQuote].
  const readQuoted = (q, escapes) => {
    let j = q + 1;
    let out = '';
    for (;;) {
      if (j >= n) fail('unterminated string constant', q);
      const c = text[j];
      if (c === "'") {
        if (text[j + 1] === "'") {
          out += "'";
          j += 2;
          continue;
        }
        return [out, j + 1];
      }
      if (escapes && c === '\\') {
        if (j + 1 >= n) fail('unterminated string constant', q);
        const d = text[j + 1];
        const simple = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (d in simple) {
          out += simple[d];
          j += 2;
        } else if (d >= '0' && d <= '7') {
          const m = /^[0-7]{1,3}/.exec(text.slice(j + 1, j + 4))[0];
          out += String.fromCharCode(parseInt(m, 8));
          j += 1 + m.length;
        } else if (d === 'x' && /[0-9A-Fa-f]/.test(text[j + 2] ?? '')) {
          const m = /^[0-9A-Fa-f]{1,2}/.exec(text.slice(j + 2, j + 4))[0];
          out += String.fromCharCode(parseInt(m, 16));
          j += 2 + m.length;
        } else if ((d === 'u' || d === 'U') && /^[0-9A-Fa-f]+$/.test(text.slice(j + 2, j + 2 + (d === 'u' ? 4 : 8)))) {
          const len = d === 'u' ? 4 : 8;
          if (text.slice(j + 2, j + 2 + len).length !== len) fail('invalid Unicode escape', j);
          out += String.fromCodePoint(parseInt(text.slice(j + 2, j + 2 + len), 16));
          j += 2 + len;
        } else {
          out += d;
          j += 2;
        }
        continue;
      }
      out += c;
      j++;
    }
  };

  // After a string constant ends at `j`, PostgreSQL joins a following
  // constant when only whitespace (and -- comments) containing at least one
  // newline separates them. Returns the offset of that next quote, or -1.
  const continuationAt = (j) => {
    let k = j;
    let sawNewline = false;
    while (k < n) {
      const c = text[k];
      if (c === '\n') {
        sawNewline = true;
        k++;
      } else if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
        k++;
      } else if (c === '-' && text[k + 1] === '-') {
        while (k < n && text[k] !== '\n') k++;
      } else break;
    }
    return sawNewline && text[k] === "'" ? k : -1;
  };

  let i = 0;
  while (i < n) {
    const c = text[i];
    const c2 = text[i + 1];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\v') {
      i++;
      continue;
    }
    if (c === '-' && c2 === '-') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && c2 === '*') {
      let depth = 1;
      let j = i + 2;
      while (depth > 0) {
        if (j >= n) fail('unterminated block comment', i);
        if (text[j] === '/' && text[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (text[j] === '*' && text[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      i = j;
      continue;
    }
    const isE = (c === 'E' || c === 'e') && c2 === "'";
    if (c === "'" || isE) {
      const q = isE ? i + 1 : i;
      let [value, j] = readQuoted(q, isE);
      let continued = false;
      for (let k = continuationAt(j); k !== -1; k = continuationAt(j)) {
        const [more, after] = readQuoted(k, isE);
        value += more;
        j = after;
        continued = true;
      }
      push('string', value, i, j, { escape: isE, continued });
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let out = '';
      for (;;) {
        if (j >= n) fail('unterminated quoted identifier', i);
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            out += '"';
            j += 2;
            continue;
          }
          break;
        }
        out += text[j];
        j++;
      }
      if (out.length === 0) fail('zero-length delimited identifier', i);
      push('qident', out, i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$') {
      if (c2 >= '0' && c2 <= '9') {
        let j = i + 1;
        while (j < n && text[j] >= '0' && text[j] <= '9') j++;
        push('param', text.slice(i, j), i, j);
        i = j;
        continue;
      }
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(text);
      if (m) {
        const delim = m[0];
        const bodyStart = i + delim.length;
        const close = text.indexOf(delim, bodyStart);
        if (close === -1) fail('unterminated dollar-quoted string', i);
        push('dollar', text.slice(bodyStart, close), i, close + delim.length, { tag: delim.slice(1, -1), bodyStart });
        i = close + delim.length;
        continue;
      }
      fail('unexpected "$"', i);
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < n && IDENT_PART.test(text[j])) j++;
      const raw = text.slice(i, j);
      push('word', foldCase(raw), i, j, { raw });
      i = j;
      continue;
    }
    if ((c >= '0' && c <= '9') || (c === '.' && c2 >= '0' && c2 <= '9')) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(text);
      push('number', m[0], i, i + m[0].length);
      i += m[0].length;
      continue;
    }
    if (c === ':') {
      if (c2 === ':') {
        push('punct', '::', i, i + 2);
        i += 2;
      } else {
        push('punct', ':', i, i + 1);
        i++;
      }
      continue;
    }
    if (c === '.' || PUNCT.includes(c)) {
      push('punct', c, i, i + 1);
      i++;
      continue;
    }
    if (OP_CHARS.includes(c)) {
      let j = i + 1;
      while (j < n && OP_CHARS.includes(text[j])) {
        if ((text[j] === '-' && text[j + 1] === '-') || (text[j] === '/' && text[j + 1] === '*')) break;
        j++;
      }
      push('op', text.slice(i, j), i, j);
      i = j;
      continue;
    }
    fail(`unexpected character ${JSON.stringify(c)}`, i);
  }
  return tokens;
}

const isWord = (t, w) => t !== undefined && t.type === 'word' && t.value === w;

// True when the statement so far is CREATE [OR REPLACE] FUNCTION|PROCEDURE,
// the only statements whose SQL-standard body (BEGIN ATOMIC ... END) may
// contain semicolons.
function isCreateRoutine(tokens) {
  let k = 0;
  if (!isWord(tokens[k], 'create')) return false;
  k++;
  if (isWord(tokens[k], 'or') && isWord(tokens[k + 1], 'replace')) k += 2;
  return isWord(tokens[k], 'function') || isWord(tokens[k], 'procedure');
}

/**
 * Split SQL text into statements. Returns objects with
 * { tokens, text, line, column, endLine, terminated, balanced }.
 */
export function splitStatements(input, preTokenized) {
  const text = normalizeNewlines(input);
  const tokens = preTokenized ?? tokenize(text);
  const out = [];
  let cur = [];
  let paren = 0;
  let atomic = 0;
  const flush = (terminated) => {
    if (cur.length === 0) return;
    const first = cur[0];
    const last = cur[cur.length - 1];
    out.push({
      tokens: cur,
      text: text.slice(first.start, last.end),
      line: first.line,
      column: first.column,
      endLine: last.line,
      terminated,
      balanced: paren === 0 && atomic === 0,
    });
    cur = [];
  };
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === 'punct' && t.value === ';' && paren === 0 && atomic === 0) {
      flush(true);
      paren = 0;
      continue;
    }
    cur.push(t);
    if (t.type === 'punct' && t.value === '(') paren++;
    else if (t.type === 'punct' && t.value === ')') paren = Math.max(0, paren - 1);
    else if (t.type === 'word' && paren === 0 && isCreateRoutine(cur)) {
      if (t.value === 'begin' && isWord(tokens[k + 1], 'atomic')) atomic++;
      else if (atomic > 0 && t.value === 'case') atomic++;
      else if (atomic > 0 && t.value === 'end') atomic--;
    }
  }
  flush(false);
  return out;
}
