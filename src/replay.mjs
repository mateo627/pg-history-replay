// Deterministic replay of function history across ordered migration folders.
//
// The SQL forms recognised here follow the synopses of CREATE FUNCTION,
// CREATE PROCEDURE, ALTER FUNCTION/PROCEDURE/ROUTINE, DROP
// FUNCTION/PROCEDURE/ROUTINE, DROP SCHEMA and DO in the PostgreSQL
// documentation. Anything that could change functions but cannot be read
// statically (function DDL inside DO, dynamic EXECUTE, other DO content, an
// unreadable signature, a truncated file) becomes a refusal.
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenize, splitStatements, normalizeNewlines, SqlLexError } from './splitter.mjs';

export const LEDGER_FORMAT = 'pg-history-replay/ledger@1';

export class ReplayError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'ReplayError';
    this.code = code;
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ------------------------------------------------------------------ planning
const ORDERS = new Set(['interleave', 'concat']);
const DUPLICATE_POLICIES = new Set(['error', 'last-wins']);

/**
 * Decide the replay order.
 * listings: [{ dir, files: [relative forward-slash paths] }] in precedence order.
 * interleave: every file sorted by relative path, ties by folder order.
 * concat: each folder in full, in the order given.
 * The same relative path in several folders is an error, or with
 * onDuplicate 'last-wins' the copy in the latest folder is kept.
 */
export function planMigrations(listings, { order = 'interleave', onDuplicate = 'error' } = {}) {
  if (!ORDERS.has(order)) throw new ReplayError('BAD_OPTION', `order must be interleave or concat, not ${JSON.stringify(order)}`);
  if (!DUPLICATE_POLICIES.has(onDuplicate)) throw new ReplayError('BAD_OPTION', `onDuplicate must be error or last-wins, not ${JSON.stringify(onDuplicate)}`);
  const entries = [];
  listings.forEach((listing, dirIndex) => {
    for (const path of listing.files) entries.push({ dir: listing.dir, dirIndex, path, skip: false });
  });
  const byPath = new Map();
  for (const e of entries) {
    if (!byPath.has(e.path)) byPath.set(e.path, []);
    byPath.get(e.path).push(e);
  }
  const skipped = [];
  const clashes = [];
  for (const [path, list] of byPath) {
    if (list.length < 2) continue;
    if (onDuplicate === 'error') {
      clashes.push(`${path} (in ${list.map((e) => e.dir).join(', ')})`);
      continue;
    }
    const winner = list[list.length - 1];
    for (const e of list.slice(0, -1)) {
      e.skip = true;
      skipped.push({ dir: e.dir, path: e.path, shadowedBy: winner.dir });
    }
  }
  if (clashes.length) {
    throw new ReplayError('DUPLICATE_MIGRATION', `the same relative path is in several folders: ${clashes.sort(compareText).join('; ')}. Pass --on-duplicate last-wins to let the later folder win.`);
  }
  const kept = entries.filter((e) => !e.skip);
  if (order === 'interleave') kept.sort((a, b) => compareText(a.path, b.path) || a.dirIndex - b.dirIndex);
  else kept.sort((a, b) => a.dirIndex - b.dirIndex || compareText(a.path, b.path));
  skipped.sort((a, b) => compareText(a.path, b.path) || compareText(a.dir, b.dir));
  return { order, onDuplicate, files: kept.map(({ dir, path }) => ({ dir, path })), skipped };
}

// ------------------------------------------------------------------ token helpers
const W = (t, w) => t !== undefined && t.type === 'word' && t.value === w;
const P = (t, v) => t !== undefined && t.type === 'punct' && t.value === v;
const isName = (t) => t !== undefined && (t.type === 'word' || t.type === 'qident');
const isOp = (t, v) => t !== undefined && t.type === 'op' && t.value === v;

export function quoteIdent(s) {
  return /^[a-z_][a-z0-9_$]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
}

function readName(t, k) {
  if (!isName(t[k])) return null;
  const parts = [t[k].value];
  k++;
  while (P(t[k], '.') && isName(t[k + 1])) {
    parts.push(t[k + 1].value);
    k += 2;
  }
  return { parts, next: k };
}

function skipParens(t, k) {
  let depth = 0;
  for (; k < t.length; k++) {
    if (P(t[k], '(')) depth++;
    else if (P(t[k], ')')) {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return t.length;
}

function render(toks) {
  return toks
    .map((x) => {
      if (x.type === 'word') return x.value;
      if (x.type === 'qident') return quoteIdent(x.value);
      if (x.type === 'string' || x.type === 'dollar') return `'${x.value.replace(/'/g, "''")}'`;
      return x.value;
    })
    .join(' ');
}

// ------------------------------------------------------------------ types and signatures
// Type name aliases from the "Data Types" table of the PostgreSQL docs.
const TYPE_ALIASES = new Map(
  Object.entries({
    int: 'integer',
    int4: 'integer',
    integer: 'integer',
    int2: 'smallint',
    smallint: 'smallint',
    int8: 'bigint',
    bigint: 'bigint',
    float4: 'real',
    real: 'real',
    float8: 'double precision',
    'double precision': 'double precision',
    bool: 'boolean',
    boolean: 'boolean',
    varchar: 'character varying',
    'character varying': 'character varying',
    'char varying': 'character varying',
    'national character varying': 'character varying',
    'national char varying': 'character varying',
    char: 'character',
    character: 'character',
    bpchar: 'character',
    nchar: 'character',
    'national character': 'character',
    'national char': 'character',
    decimal: 'numeric',
    numeric: 'numeric',
    timestamptz: 'timestamp with time zone',
    'timestamp with time zone': 'timestamp with time zone',
    timestamp: 'timestamp without time zone',
    'timestamp without time zone': 'timestamp without time zone',
    timetz: 'time with time zone',
    'time with time zone': 'time with time zone',
    time: 'time without time zone',
    'time without time zone': 'time without time zone',
    varbit: 'bit varying',
    'bit varying': 'bit varying',
  }),
);
const INTERVAL_FIELDS = new Set(['year', 'month', 'day', 'hour', 'minute', 'second', 'to']);
const ARG_MODES = new Set(['in', 'out', 'inout', 'variadic']);

/** Canonical type name, or null when the tokens are not a type this tool can read. */
export function normalizeType(toks) {
  if (toks.length === 0) return null;
  let text = '';
  let array = false;
  let typmod = null;
  for (let k = 0; k < toks.length; k++) {
    const x = toks[k];
    if (P(x, '(')) {
      const end = skipParens(toks, k);
      if (!P(toks[end - 1], ')')) return null;
      if (typmod === null && toks[k + 1]?.type === 'number') typmod = Number(toks[k + 1].value);
      k = end - 1;
      continue;
    }
    if (P(x, '[')) {
      let j = k + 1;
      while (j < toks.length && !P(toks[j], ']')) j++;
      if (j >= toks.length) return null;
      array = true;
      k = j;
      continue;
    }
    if (W(x, 'array')) {
      array = true;
      continue;
    }
    if (P(x, '.')) {
      text += '.';
      continue;
    }
    const piece = x.type === 'word' ? x.value : x.type === 'qident' ? quoteIdent(x.value) : null;
    if (piece === null) return null;
    text += text === '' || text.endsWith('.') ? piece : ` ${piece}`;
  }
  if (text.startsWith('pg_catalog.')) text = text.slice('pg_catalog.'.length);
  let base;
  if (text === 'float') base = typmod !== null && typmod <= 24 ? 'real' : 'double precision';
  else if (text.startsWith('interval') && text.split(' ').slice(1).every((w) => INTERVAL_FIELDS.has(w))) base = 'interval';
  else base = TYPE_ALIASES.get(text) ?? text;
  return array ? `${base}[]` : base;
}

function looksLikeWholeType(toks) {
  const [a, b] = toks;
  if (P(b, '(') || P(b, '[') || P(b, '.') || isOp(b, '%')) return true;
  if (a?.type !== 'word' || b?.type !== 'word') return false;
  const pairs = {
    double: ['precision'],
    character: ['varying'],
    char: ['varying'],
    national: ['character', 'char'],
    bit: ['varying'],
    time: ['with', 'without'],
    timestamp: ['with', 'without'],
    interval: [...INTERVAL_FIELDS],
  };
  return (pairs[a.value] ?? []).includes(b.value);
}

/** { mode, name, type } for one argument declaration; type is null when unreadable. */
export function parseArg(argTokens) {
  let toks = [];
  let depth = 0;
  for (const x of argTokens) {
    if (P(x, '(') || P(x, '[')) depth++;
    else if (P(x, ')') || P(x, ']')) depth--;
    if (depth === 0 && (W(x, 'default') || isOp(x, '='))) break;
    toks.push(x);
  }
  let mode = 'in';
  if (toks.length > 1 && toks[0].type === 'word' && ARG_MODES.has(toks[0].value)) {
    mode = toks[0].value;
    toks = toks.slice(1);
  } else if (toks.length > 2 && toks[1].type === 'word' && ARG_MODES.has(toks[1].value)) {
    mode = toks[1].value;
    toks = [toks[0], ...toks.slice(2)];
  }
  let name = null;
  if (toks.length > 1 && !looksLikeWholeType(toks)) {
    name = toks[0].value;
    toks = toks.slice(1);
  }
  return { mode, name, type: normalizeType(toks) };
}

function splitArgs(t, open) {
  const end = skipParens(t, open);
  const inner = t.slice(open + 1, end - 1);
  const args = [];
  let cur = [];
  let depth = 0;
  for (const x of inner) {
    if (P(x, '(') || P(x, '[')) depth++;
    else if (P(x, ')') || P(x, ']')) depth--;
    if (depth === 0 && P(x, ',')) {
      args.push(cur);
      cur = [];
    } else cur.push(x);
  }
  if (cur.length) args.push(cur);
  return { args, next: end };
}

/**
 * `name [ ( args ) ]` at t[k] -> { schema, name, argTypes | null, unreadable, next }.
 * OUT arguments are left out of the identity, as the ALTER FUNCTION and DROP
 * FUNCTION docs describe.
 */
function readRoutineRef(t, k, defaultSchema) {
  const n = readName(t, k);
  if (!n) return null;
  const parts = n.parts.slice(-2);
  const schema = parts.length === 2 ? parts[0] : defaultSchema;
  const name = parts[parts.length - 1];
  if (!P(t[n.next], '(')) return { schema, name, argTypes: null, unreadable: false, next: n.next };
  const { args, next } = splitArgs(t, n.next);
  const argTypes = [];
  let unreadable = false;
  for (const a of args) {
    const { mode, type } = parseArg(a);
    if (type === null) unreadable = true;
    if (mode === 'out') continue;
    argTypes.push(type);
  }
  return { schema, name, argTypes, unreadable, next };
}

const fnKey = (schema, name, argTypes) => `${schema}\u0000${name}\u0000${argTypes.join(',')}`;
const signatureOf = (f) => `${quoteIdent(f.schema)}.${quoteIdent(f.name)}(${f.argTypes.join(', ')})`;

// ------------------------------------------------------------------ attributes
const ATTRIBUTE_WORDS = new Set([
  'language',
  'as',
  'immutable',
  'stable',
  'volatile',
  'strict',
  'called',
  'security',
  'external',
  'leakproof',
  'not',
  'cost',
  'rows',
  'support',
  'set',
  'parallel',
  'window',
  'transform',
  'begin',
  'return',
  'returns',
]);

function freshAttributes(kind) {
  return {
    kind,
    returns: null,
    language: null,
    security: 'invoker',
    volatility: 'volatile',
    strict: false,
    leakproof: false,
    parallel: 'unsafe',
    config: {},
    owner: null,
    bodySha256: null,
  };
}

/** Read `= v[, v]`, `TO v[, v]`, `TO DEFAULT`, `FROM CURRENT` after `SET param`. */
function readSetValue(t, k) {
  if (W(t[k], 'from') && W(t[k + 1], 'current')) return { value: 'FROM CURRENT', next: k + 2 };
  if (!(W(t[k], 'to') || isOp(t[k], '='))) return { value: undefined, next: k };
  k++;
  if (W(t[k], 'default')) return { value: null, next: k + 1 };
  const items = [];
  for (;;) {
    const v = t[k];
    if ((isOp(v, '-') || isOp(v, '+')) && t[k + 1]?.type === 'number') {
      items.push(`${v.value === '-' ? '-' : ''}${t[k + 1].value}`);
      k += 2;
    } else if (v && ['word', 'qident', 'string', 'dollar', 'number'].includes(v.type)) {
      items.push(v.value);
      k++;
    } else break;
    if (!P(t[k], ',')) break;
    k++;
  }
  return { value: items.length ? items : undefined, next: k };
}

function applySet(attrs, param, value) {
  if (value === undefined) return;
  if (value === null) delete attrs.config[param];
  else attrs.config[param] = value;
}

/**
 * Behaviour clauses shared by CREATE and ALTER. Returns the next index, or
 * -1 when t[k] is not one of them.
 */
function readCommonClause(t, k, attrs) {
  const x = t[k];
  if (W(x, 'immutable') || W(x, 'stable') || W(x, 'volatile')) {
    attrs.volatility = x.value;
    return k + 1;
  }
  if (W(x, 'strict')) {
    attrs.strict = true;
    return k + 1;
  }
  if (W(x, 'called') && W(t[k + 1], 'on') && W(t[k + 2], 'null') && W(t[k + 3], 'input')) {
    attrs.strict = false;
    return k + 4;
  }
  if (W(x, 'returns') && W(t[k + 1], 'null') && W(t[k + 2], 'on') && W(t[k + 3], 'null') && W(t[k + 4], 'input')) {
    attrs.strict = true;
    return k + 5;
  }
  // EXTERNAL before SECURITY is a noise word; both callers skip unknown words.
  if (W(x, 'security') && (W(t[k + 1], 'definer') || W(t[k + 1], 'invoker'))) {
    attrs.security = t[k + 1].value;
    return k + 2;
  }
  if (W(x, 'leakproof')) {
    attrs.leakproof = true;
    return k + 1;
  }
  if (W(x, 'not') && W(t[k + 1], 'leakproof')) {
    attrs.leakproof = false;
    return k + 2;
  }
  if (W(x, 'parallel') && isName(t[k + 1])) {
    attrs.parallel = t[k + 1].value;
    return k + 2;
  }
  if (W(x, 'set') && isName(t[k + 1]) && !W(t[k + 1], 'schema')) {
    const param = t[k + 1].value.toLowerCase();
    const { value, next } = readSetValue(t, k + 2);
    applySet(attrs, param, value);
    return next;
  }
  return -1;
}

function readCreateAttributes(t, k, attrs) {
  while (k < t.length) {
    const x = t[k];
    const common = readCommonClause(t, k, attrs);
    if (common !== -1) {
      k = common;
      continue;
    }
    if (W(x, 'returns')) {
      k++;
      if (W(t[k], 'table') && P(t[k + 1], '(')) {
        const { args, next } = splitArgs(t, k + 1);
        const cols = args.map((a) => {
          const p = parseArg(a);
          return `${p.name === null ? '' : `${quoteIdent(p.name)} `}${p.type ?? render(a)}`;
        });
        attrs.returns = `table(${cols.join(', ')})`;
        k = next;
        continue;
      }
      let setof = false;
      if (W(t[k], 'setof')) {
        setof = true;
        k++;
      }
      const typeToks = [];
      while (k < t.length && !(t[k].type === 'word' && ATTRIBUTE_WORDS.has(t[k].value))) {
        if (P(t[k], '(')) {
          const end = skipParens(t, k);
          typeToks.push(...t.slice(k, end));
          k = end;
          continue;
        }
        typeToks.push(t[k]);
        k++;
      }
      attrs.returns = `${setof ? 'setof ' : ''}${normalizeType(typeToks) ?? render(typeToks)}`;
      continue;
    }
    if (W(x, 'language') && t[k + 1]) {
      attrs.language = String(t[k + 1].value).toLowerCase();
      k += 2;
      continue;
    }
    if (W(x, 'as') && (t[k + 1]?.type === 'string' || t[k + 1]?.type === 'dollar')) {
      const parts = [t[k + 1].value];
      k += 2;
      while (P(t[k], ',') && (t[k + 1]?.type === 'string' || t[k + 1]?.type === 'dollar')) {
        parts.push(t[k + 1].value);
        k += 2;
      }
      attrs.bodySha256 = sha256(parts.length === 1 ? parts[0] : JSON.stringify(parts));
      continue;
    }
    if (W(x, 'begin') && W(t[k + 1], 'atomic')) {
      let depth = 1;
      let j = k + 2;
      for (; j < t.length && depth > 0; j++) {
        if (W(t[j], 'case')) depth++;
        else if (W(t[j], 'end')) depth--;
      }
      attrs.bodySha256 = sha256(render(t.slice(k, j)));
      k = j;
      continue;
    }
    if (W(x, 'return')) {
      attrs.bodySha256 = sha256(render(t.slice(k)));
      k = t.length;
      continue;
    }
    if (P(x, '(')) {
      k = skipParens(t, k);
      continue;
    }
    k++;
  }
}

// ------------------------------------------------------------------ DO blocks
const DDL_IN_TEXT =
  /\b(?:create\s+(?:or\s+replace\s+)?(?:function|procedure)|alter\s+(?:function|procedure|routine)|drop\s+(?:function|procedure|routine)(?:\s+if\s+exists)?)\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)/gi;

/** If seg[i] starts function DDL, return { what, nameAt } else null. */
function functionDdlAt(seg, i) {
  const x = seg[i];
  if (W(x, 'create')) {
    let j = i + 1;
    if (W(seg[j], 'or') && W(seg[j + 1], 'replace')) j += 2;
    if (W(seg[j], 'function') || W(seg[j], 'procedure')) return { what: `CREATE ${seg[j].value.toUpperCase()}`, nameAt: j + 1 };
    return null;
  }
  if (W(x, 'alter') || W(x, 'drop')) {
    const j = i + 1;
    if (W(seg[j], 'function') || W(seg[j], 'procedure') || W(seg[j], 'routine')) {
      let nameAt = j + 1;
      if (W(x, 'drop') && W(seg[nameAt], 'if') && W(seg[nameAt + 1], 'exists')) nameAt += 2;
      return { what: `${x.value.toUpperCase()} ${seg[j].value.toUpperCase()}`, nameAt };
    }
  }
  return null;
}

function splitSegments(tokens) {
  const segments = [];
  let cur = [];
  let depth = 0;
  for (const x of tokens) {
    if (P(x, '(')) depth++;
    else if (P(x, ')')) depth = Math.max(0, depth - 1);
    if (depth === 0 && P(x, ';')) {
      if (cur.length) segments.push(cur);
      cur = [];
    } else cur.push(x);
  }
  if (cur.length) segments.push(cur);
  return segments;
}

/**
 * Inspect a DO statement. Returns [] when the body is BEGIN, literal
 * GRANT/REVOKE statements, END; otherwise a list of refusal drafts.
 */
function inspectDo(stmt) {
  const t = stmt.tokens;
  let lang = 'plpgsql';
  let body = null;
  const opaque = (reason) => [{ code: 'OPAQUE_DO_BLOCK', line: stmt.line, column: stmt.column, reason, excerpt: oneLine(stmt.text), hints: [] }];
  for (let k = 1; k < t.length; k++) {
    if (W(t[k], 'language') && t[k + 1] && (isName(t[k + 1]) || t[k + 1].type === 'string')) {
      lang = String(t[k + 1].value).toLowerCase();
      k++;
    } else if ((t[k].type === 'string' || t[k].type === 'dollar') && body === null) body = t[k];
    else return opaque('unrecognised DO syntax');
  }
  if (body === null) return opaque('no body');
  if (lang !== 'plpgsql') return opaque(`language ${lang}`);
  let bt;
  const bodyText = normalizeNewlines(body.value);
  try {
    bt = tokenize(bodyText);
  } catch (e) {
    if (!(e instanceof SqlLexError)) throw e;
    return opaque(`body does not parse: ${e.reason}`);
  }
  const prefix = body.type === 'dollar' ? body.tag.length + 2 : body.escape ? 2 : 1;
  const where = (x) => ({ line: body.line + x.line - 1, column: x.line === 1 ? body.column + prefix + x.column - 1 : x.column });

  // Hints: names after hidden DDL keywords, regproc/regprocedure literals,
  // and DDL names inside string constants of the body.
  const hints = new Set();
  bt.forEach((x, i) => {
    if (x.type === 'string' && P(bt[i + 1], '::') && (W(bt[i + 2], 'regproc') || W(bt[i + 2], 'regprocedure'))) hints.add(x.value);
    if (x.type === 'string' || x.type === 'dollar') {
      for (const m of x.value.matchAll(DDL_IN_TEXT)) {
        const raw = m[1].replace(/\s+/g, '');
        hints.add(raw.includes('"') ? raw : raw.toLowerCase());
      }
    }
  });

  const segments = splitSegments(bt);
  const found = [];
  for (const seg of segments) {
    let sawGrant = false;
    for (let i = 0; i < seg.length; i++) {
      const x = seg[i];
      if (W(x, 'grant') || W(x, 'revoke')) sawGrant = true;
      const excerpt = () => oneLine(bodyText.slice(x.start, seg[seg.length - 1].end));
      if (W(x, 'execute') && !sawGrant) {
        found.push({ code: 'DYNAMIC_EXECUTE', ...where(x), reason: 'EXECUTE', excerpt: excerpt() });
        continue;
      }
      const ddl = functionDdlAt(seg, i);
      if (ddl) {
        const n = readName(seg, ddl.nameAt);
        if (n) hints.add(n.parts.map(quoteIdent).join('.'));
        found.push({ code: 'HIDDEN_FUNCTION_DDL', ...where(x), reason: ddl.what, excerpt: excerpt() });
      }
    }
  }
  const hintList = [...hints].sort(compareText);
  if (found.length) return found.map((f) => ({ ...f, hints: hintList }));

  // Accept only: BEGIN (GRANT|REVOKE ...;)* END [;]
  const core = bt.slice();
  while (core.length && P(core[core.length - 1], ';')) core.pop();
  const shapeOk = core.length >= 2 && W(core[0], 'begin') && W(core[core.length - 1], 'end');
  const inner = shapeOk ? splitSegments(core.slice(1, -1)) : null;
  if (inner && inner.every((seg) => W(seg[0], 'grant') || W(seg[0], 'revoke'))) return [];
  return opaque(shapeOk ? 'statements other than GRANT or REVOKE' : 'not a plain BEGIN ... END block').map((r) => ({ ...r, hints: hintList }));
}

function oneLine(text) {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}

const MESSAGES = {
  HIDDEN_FUNCTION_DDL: (r) => `DO block hides function DDL (${r.reason}); the replay cannot apply it, so the function ledger would be wrong. Move the statement out of the DO block.`,
  DYNAMIC_EXECUTE: () => 'DO block runs dynamic SQL with EXECUTE; its effect on functions cannot be read statically.',
  OPAQUE_DO_BLOCK: (r) => `DO block is not limited to literal GRANT and REVOKE statements (${r.reason}); the replay cannot prove it leaves functions unchanged.`,
  UNREADABLE_SIGNATURE: (r) => `cannot read the function signature (${r.reason}).`,
  UNTERMINATED_STATEMENT: () => 'the file ends inside an unclosed parenthesis or BEGIN ATOMIC block.',
  LEX_ERROR: (r) => `the file cannot be tokenized: ${r.reason}.`,
};

// ------------------------------------------------------------------ replay
class Replayer {
  constructor(defaultSchema) {
    this.defaultSchema = defaultSchema;
    this.functions = new Map();
    this.refusals = [];
    this.warnings = [];
  }

  refuse(file, draft, statementLine) {
    this.refusals.push({
      code: draft.code,
      file: file.label,
      dir: file.dir,
      path: file.path,
      line: draft.line,
      column: draft.column,
      statementLine,
      message: MESSAGES[draft.code](draft),
      excerpt: draft.excerpt ?? '',
      functionHints: draft.hints ?? [],
    });
  }

  warn(file, stmt, code, message) {
    this.warnings.push({ code, file: file.label, line: stmt.line, message });
  }

  matchByName(schema, name) {
    return [...this.functions.values()].filter((f) => f.schema === schema && f.name === name);
  }

  /** Resolve a reference: { found: [entries] } or { ambiguous: true } */
  resolve(ref) {
    if (ref.argTypes !== null) {
      const f = this.functions.get(fnKey(ref.schema, ref.name, ref.argTypes));
      return { found: f ? [f] : [] };
    }
    const m = this.matchByName(ref.schema, ref.name);
    return m.length > 1 ? { ambiguous: true, found: [] } : { found: m };
  }

  statement(file, stmt) {
    const t = stmt.tokens;
    const loc = { file: file.label, line: stmt.line };
    if (!stmt.balanced) {
      this.refuse(file, { code: 'UNTERMINATED_STATEMENT', line: stmt.line, column: stmt.column, excerpt: oneLine(stmt.text) }, stmt.line);
      return;
    }
    if (W(t[0], 'do')) {
      for (const draft of inspectDo(stmt)) this.refuse(file, draft, stmt.line);
      return;
    }
    if (W(t[0], 'create')) {
      let k = 1;
      let orReplace = false;
      if (W(t[k], 'or') && W(t[k + 1], 'replace')) {
        orReplace = true;
        k += 2;
      }
      if (W(t[k], 'function') || W(t[k], 'procedure')) return this.create(file, stmt, t, k, orReplace, loc);
      if (W(t[k], 'extension')) this.warn(file, stmt, 'EXTENSION_NOT_TRACKED', 'CREATE EXTENSION can create functions this replay does not see.');
      return;
    }
    if (W(t[0], 'alter') && (W(t[1], 'function') || W(t[1], 'procedure') || W(t[1], 'routine'))) return this.alter(file, stmt, t, loc);
    if (W(t[0], 'drop') && (W(t[1], 'function') || W(t[1], 'procedure') || W(t[1], 'routine'))) return this.drop(file, stmt, t);
    if (W(t[0], 'drop') && W(t[1], 'schema')) return this.dropSchema(file, stmt, t);
  }

  create(file, stmt, t, k, orReplace, loc) {
    const kind = t[k].value;
    const ref = readRoutineRef(t, k + 1, this.defaultSchema);
    if (!ref || ref.argTypes === null || ref.unreadable) {
      this.refuse(file, { code: 'UNREADABLE_SIGNATURE', line: stmt.line, column: stmt.column, reason: ref ? 'argument type' : 'routine name', excerpt: oneLine(stmt.text) }, stmt.line);
      return;
    }
    const attrs = freshAttributes(kind);
    readCreateAttributes(t, ref.next, attrs);
    const key = fnKey(ref.schema, ref.name, ref.argTypes);
    const existing = this.functions.get(key);
    if (existing && !orReplace) this.warn(file, stmt, 'DUPLICATE_CREATE', `${signatureOf(existing)} already exists; PostgreSQL rejects CREATE without OR REPLACE.`);
    const history = existing ? [...existing.history, { op: orReplace ? 'replace' : 'create', ...loc }] : [{ op: 'create', ...loc }];
    this.functions.set(key, { schema: ref.schema, name: ref.name, argTypes: ref.argTypes, ...attrs, history });
  }

  alter(file, stmt, t, loc) {
    const ref = readRoutineRef(t, 2, this.defaultSchema);
    if (!ref || ref.unreadable) {
      this.refuse(file, { code: 'UNREADABLE_SIGNATURE', line: stmt.line, column: stmt.column, reason: ref ? 'argument type' : 'routine name', excerpt: oneLine(stmt.text) }, stmt.line);
      return;
    }
    const r = this.resolve(ref);
    if (r.ambiguous) {
      this.warn(file, stmt, 'AMBIGUOUS_REFERENCE', `${ref.schema}.${ref.name} names several overloads; PostgreSQL rejects the statement and nothing changes.`);
      return;
    }
    if (r.found.length === 0) {
      this.warn(file, stmt, 'UNKNOWN_FUNCTION', `${ref.schema}.${ref.name} was not created by the replayed migrations.`);
      return;
    }
    const f = r.found[0];
    let altered = false;
    const move = (op, schema, name) => {
      this.functions.delete(fnKey(f.schema, f.name, f.argTypes));
      f.schema = schema;
      f.name = name;
      this.functions.set(fnKey(f.schema, f.name, f.argTypes), f);
      f.history.push({ op, ...loc });
    };
    let k = ref.next;
    while (k < t.length) {
      if (W(t[k], 'rename') && W(t[k + 1], 'to') && isName(t[k + 2])) {
        move('rename', f.schema, t[k + 2].value);
        k += 3;
        continue;
      }
      if (W(t[k], 'set') && W(t[k + 1], 'schema') && isName(t[k + 2])) {
        move('set-schema', t[k + 2].value, f.name);
        k += 3;
        continue;
      }
      if (W(t[k], 'owner') && W(t[k + 1], 'to') && isName(t[k + 2])) {
        f.owner = t[k + 2].value;
        altered = true;
        k += 3;
        continue;
      }
      if (W(t[k], 'reset') && isName(t[k + 1])) {
        if (W(t[k + 1], 'all')) f.config = {};
        else delete f.config[t[k + 1].value.toLowerCase()];
        altered = true;
        k += 2;
        continue;
      }
      const next = readCommonClause(t, k, f);
      if (next !== -1) {
        altered = true;
        k = next;
        continue;
      }
      k++;
    }
    if (altered) f.history.push({ op: 'alter', ...loc });
  }

  drop(file, stmt, t) {
    let k = 2;
    let ifExists = false;
    if (W(t[k], 'if') && W(t[k + 1], 'exists')) {
      ifExists = true;
      k += 2;
    }
    for (;;) {
      const ref = readRoutineRef(t, k, this.defaultSchema);
      if (!ref) return;
      if (ref.unreadable) {
        this.refuse(file, { code: 'UNREADABLE_SIGNATURE', line: stmt.line, column: stmt.column, reason: 'argument type', excerpt: oneLine(stmt.text) }, stmt.line);
        return;
      }
      const r = this.resolve(ref);
      if (r.ambiguous) this.warn(file, stmt, 'AMBIGUOUS_REFERENCE', `${ref.schema}.${ref.name} names several overloads; PostgreSQL rejects the statement and nothing changes.`);
      else if (r.found.length === 0 && !ifExists) this.warn(file, stmt, 'UNKNOWN_FUNCTION', `${ref.schema}.${ref.name} was not created by the replayed migrations.`);
      for (const f of r.found) this.functions.delete(fnKey(f.schema, f.name, f.argTypes));
      if (!P(t[ref.next], ',')) return;
      k = ref.next + 1;
    }
  }

  dropSchema(file, stmt, t) {
    let k = 2;
    if (W(t[k], 'if') && W(t[k + 1], 'exists')) k += 2;
    const schemas = [];
    while (isName(t[k])) {
      schemas.push(t[k].value);
      k++;
      if (!P(t[k], ',')) break;
      k++;
    }
    const cascade = W(t[k], 'cascade');
    const victims = [...this.functions.values()].filter((f) => schemas.includes(f.schema));
    if (victims.length && !cascade) {
      this.warn(file, stmt, 'SCHEMA_NOT_EMPTY', `DROP SCHEMA without CASCADE on a schema with functions; PostgreSQL rejects it and nothing changes.`);
      return;
    }
    for (const f of victims) this.functions.delete(fnKey(f.schema, f.name, f.argTypes));
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort(compareText)) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

/**
 * Replay files in the order given.
 * files: [{ dir, path, text }]; dir is a display label for the folder.
 */
export function replayFiles(files, { order = null, onDuplicate = null, skipped = [], defaultSchema = 'public' } = {}) {
  const rp = new Replayer(defaultSchema);
  const fileRecords = [];
  for (const f of files) {
    const file = { dir: f.dir, path: f.path, label: `${f.dir}/${f.path}` };
    fileRecords.push({ dir: f.dir, path: f.path, sha256: sha256(f.text) });
    let statements;
    try {
      statements = splitStatements(f.text.replace(/^\uFEFF/, ''));
    } catch (e) {
      if (!(e instanceof SqlLexError)) throw e;
      rp.refuse(file, { code: 'LEX_ERROR', line: e.line, column: e.column, reason: e.reason }, e.line);
      continue;
    }
    for (const s of statements) rp.statement(file, s);
  }
  const functions = [...rp.functions.values()]
    .map((f) => ({ ...f, signature: signatureOf(f) }))
    .sort((a, b) => compareText(a.signature, b.signature))
    .map(canonical);
  const state = functions.map(({ history, ...rest }) => rest);
  return canonical({
    format: LEDGER_FORMAT,
    order,
    onDuplicate,
    files: fileRecords,
    skipped,
    functions,
    refusals: rp.refusals,
    warnings: rp.warnings,
    ledgerSha256: sha256(JSON.stringify(canonical(state))),
  });
}

async function collectSqlFiles(dir) {
  const out = [];
  async function walk(abs, rel) {
    for (const ent of await readdir(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(join(abs, ent.name), childRel);
      else if (ent.isFile() && /\.sql$/i.test(ent.name)) out.push(childRel);
    }
  }
  await walk(dir, '');
  return out.sort(compareText);
}

/** Read and replay migration folders. Labels are the folder arguments with forward slashes. */
export async function replayHistory(dirs, { order = 'interleave', onDuplicate = 'error', labels = null, defaultSchema = 'public' } = {}) {
  const listings = [];
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i];
    const label = labels?.[i] ?? (String(dir).replace(/\\/g, '/').replace(/\/+$/, '') || String(dir));
    let ok = false;
    try {
      ok = (await stat(dir)).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) throw new ReplayError('MISSING_DIRECTORY', `${label} is not a directory`);
    listings.push({ dir: label, abs: dir, files: await collectSqlFiles(dir) });
  }
  const plan = planMigrations(listings, { order, onDuplicate });
  const absOf = new Map(listings.map((l) => [l.dir, l.abs]));
  const files = [];
  for (const f of plan.files) files.push({ ...f, text: await readFile(join(absOf.get(f.dir), ...f.path.split('/')), 'utf8') });
  return replayFiles(files, { order: plan.order, onDuplicate: plan.onDuplicate, skipped: plan.skipped, defaultSchema });
}
