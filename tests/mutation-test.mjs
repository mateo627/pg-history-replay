// Mutation test: proves the test suite fails when a guarded behaviour breaks.
//
// Each mutant reintroduces one failure mode from FAILURE_MODES.md by editing
// exact snippets of the source in a throwaway copy of the repository, then
// runs `node --test tests/replay.test.mjs` there. A mutant is "killed" when
// the suite fails (or times out). The run passes only when the unmutated copy
// passes and every mutant is killed.
//
// The harness fails closed: a snippet that does not occur exactly once in its
// file is a harness error (exit 2), so a refactor cannot silently turn a
// mutant into a no-op.
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, availableParallelism } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_FILE = 'tests/replay.test.mjs';
const TIMEOUT_MS = 180_000;

const SPL = 'src/splitter.mjs';
const R = 'src/replay.mjs';
const C = 'src/cli.mjs';

// One edit: { id, fm, file, find, replace }. Several edits: { id, fm, edits: [{ file, find, replace }] }.
export const MUTANTS = [
  // ---- splitter
  { id: 'split-semicolon-ends-string', fm: 'FM-01', file: SPL, find: `      if (c === "'") {\n        if (text[j + 1] === "'") {`, replace: `      if (c === "'" || c === ';') {\n        if (text[j + 1] === "'") {` },
  { id: 'split-dollar-ignores-tag', fm: 'FM-01', file: SPL, find: 'const close = text.indexOf(delim, bodyStart);', replace: `const close = text.indexOf('$$', bodyStart);` },
  { id: 'split-comments-do-not-nest', fm: 'FM-02', file: SPL, find: `if (text[j] === '/' && text[j + 1] === '*') {`, replace: 'if (false) {' },
  { id: 'split-drops-trailing-statement', fm: 'FM-03', file: SPL, find: '  flush(false);\n  return out;', replace: '  return out;' },
  { id: 'split-unterminated-string-ok', fm: 'FM-04', file: SPL, find: `if (j >= n) fail('unterminated string constant', q);`, replace: 'if (j >= n) return [out, j];' },
  { id: 'split-unterminated-dollar-ok', fm: 'FM-04', file: SPL, find: `if (close === -1) fail('unterminated dollar-quoted string', i);`, replace: 'if (close === -1) break;' },
  { id: 'split-always-balanced', fm: 'FM-04', file: SPL, find: 'balanced: paren === 0 && atomic === 0,', replace: 'balanced: true,' },
  { id: 'replay-ignores-unbalanced', fm: 'FM-04', file: R, find: 'if (!stmt.balanced) {', replace: 'if (false) {' },
  { id: 'replay-swallows-lex-errors', fm: 'FM-04', file: R, find: `rp.refuse(file, { code: 'LEX_ERROR', line: e.line, column: e.column, reason: e.reason }, e.line);`, replace: 'void e;' },
  { id: 'split-ignores-begin-atomic', fm: 'FM-05', file: SPL, find: `if (t.value === 'begin' && isWord(tokens[k + 1], 'atomic')) atomic++;`, replace: 'if (false) atomic++;' },
  { id: 'split-ignores-case-in-atomic', fm: 'FM-05', file: SPL, find: `else if (atomic > 0 && t.value === 'case') atomic++;`, replace: '' },
  { id: 'split-keeps-crlf', fm: 'FM-06', file: SPL, find: String.raw`return text.replace(/\r\n?/g, '\n');`, replace: 'return text;' },

  // ---- ordering
  { id: 'order-locale-compare', fm: 'FM-10', file: R, find: `if (order === 'interleave') kept.sort((a, b) => compareText(a.path, b.path) || a.dirIndex - b.dirIndex);`, replace: `if (order === 'interleave') kept.sort((a, b) => a.path.localeCompare(b.path) || a.dirIndex - b.dirIndex);` },
  { id: 'order-concat-interleaves', fm: 'FM-11', file: R, find: 'else kept.sort((a, b) => a.dirIndex - b.dirIndex || compareText(a.path, b.path));', replace: 'else kept.sort((a, b) => compareText(a.path, b.path) || a.dirIndex - b.dirIndex);' },
  { id: 'order-duplicates-allowed', fm: 'FM-12', file: R, find: `if (onDuplicate === 'error') {`, replace: 'if (false) {' },
  {
    id: 'order-first-wins',
    fm: 'FM-12',
    edits: [
      { file: R, find: 'const winner = list[list.length - 1];', replace: 'const winner = list[0];' },
      { file: R, find: 'for (const e of list.slice(0, -1)) {', replace: 'for (const e of list.slice(1)) {' },
    ],
  },

  // ---- identity
  { id: 'type-alias-int-missing', fm: 'FM-20', file: R, find: `    int: 'integer',\n`, replace: '' },
  { id: 'type-alias-int8-missing', fm: 'FM-20', file: R, find: `    int8: 'bigint',\n`, replace: '' },
  { id: 'type-alias-varchar-missing', fm: 'FM-20', file: R, find: `    varchar: 'character varying',\n`, replace: '' },
  { id: 'type-alias-bool-missing', fm: 'FM-20', file: R, find: `    bool: 'boolean',\n`, replace: '' },
  { id: 'type-alias-timestamptz-missing', fm: 'FM-20', file: R, find: `    timestamptz: 'timestamp with time zone',\n`, replace: '' },
  { id: 'type-alias-float8-missing', fm: 'FM-20', file: R, find: `    float8: 'double precision',\n`, replace: '' },
  { id: 'type-array-dropped', fm: 'FM-20', file: R, find: '      array = true;\n      k = j;', replace: '      k = j;' },
  { id: 'type-typmod-unreadable', fm: 'FM-20', file: R, find: 'const end = skipParens(toks, k);', replace: 'return null;' },
  { id: 'identity-includes-out-args', fm: 'FM-21', file: R, find: `if (mode === 'out') continue;`, replace: '' },
  { id: 'identity-keeps-equals-default', fm: 'FM-21', file: R, find: `if (depth === 0 && (W(x, 'default') || isOp(x, '='))) break;`, replace: `if (depth === 0 && W(x, 'default')) break;` },
  { id: 'identity-keeps-arg-names', fm: 'FM-21', file: R, find: 'if (toks.length > 1 && !looksLikeWholeType(toks)) {', replace: 'if (false) {' },
  { id: 'identity-no-default-schema', fm: 'FM-22', file: R, find: 'const schema = parts.length === 2 ? parts[0] : defaultSchema;', replace: `const schema = parts.length === 2 ? parts[0] : 'pg_catalog';` },
  { id: 'identity-folds-quoted-names', fm: 'FM-22', file: SPL, find: `push('qident', out, i, j + 1);`, replace: `push('qident', foldCase(out), i, j + 1);` },
  { id: 'identity-guesses-unreadable-type', fm: 'FM-23', file: R, find: 'if (type === null) unreadable = true;', replace: '' },
  { id: 'create-accepts-unreadable', fm: 'FM-23', file: R, find: 'if (!ref || ref.argTypes === null || ref.unreadable) {', replace: 'if (!ref || ref.argTypes === null) {' },

  // ---- replay semantics
  { id: 'replace-merges-config', fm: 'FM-30', file: R, find: 'this.functions.set(key, { schema: ref.schema, name: ref.name, argTypes: ref.argTypes, ...attrs, history });', replace: 'this.functions.set(key, { schema: ref.schema, name: ref.name, argTypes: ref.argTypes, ...attrs, config: { ...existing?.config, ...attrs.config }, history });' },
  { id: 'set-to-default-kept', fm: 'FM-31', file: R, find: `if (W(t[k], 'default')) return { value: null, next: k + 1 };`, replace: '' },
  { id: 'reset-all-ignored', fm: 'FM-31', file: R, find: `if (W(t[k + 1], 'all')) f.config = {};`, replace: 'if (false) f.config = {};' },
  { id: 'reset-param-ignored', fm: 'FM-31', file: R, find: 'else delete f.config[t[k + 1].value.toLowerCase()];', replace: 'else void 0;' },
  { id: 'from-current-dropped', fm: 'FM-31', file: R, find: `return { value: 'FROM CURRENT', next: k + 2 };`, replace: 'return { value: undefined, next: k + 2 };' },
  { id: 'set-keeps-first-value-only', fm: 'FM-31', file: R, find: '    if (!P(t[k], \',\')) break;\n    k++;\n  }\n  return { value: items.length ? items : undefined, next: k };', replace: '    break;\n  }\n  return { value: items.length ? items : undefined, next: k };' },
  { id: 'alter-stops-after-first-action', fm: 'FM-31', file: R, find: '        altered = true;\n        k = next;\n        continue;', replace: '        altered = true;\n        k = t.length;\n        continue;' },
  { id: 'ambiguous-reference-applied', fm: 'FM-32', file: R, find: 'return m.length > 1 ? { ambiguous: true, found: [] } : { found: m };', replace: 'return { found: m };' },
  { id: 'drop-ignored', fm: 'FM-33', file: R, find: 'for (const f of r.found) this.functions.delete(fnKey(f.schema, f.name, f.argTypes));', replace: 'void r;' },
  { id: 'drop-only-first-name', fm: 'FM-33', file: R, find: `if (!P(t[ref.next], ',')) return;`, replace: 'return;' },
  { id: 'drop-schema-cascade-ignored', fm: 'FM-33', file: R, find: 'for (const f of victims) this.functions.delete(fnKey(f.schema, f.name, f.argTypes));', replace: 'void victims;' },
  { id: 'rename-ignored', fm: 'FM-34', file: R, find: `move('rename', f.schema, t[k + 2].value);`, replace: `move('rename', f.schema, f.name);` },
  { id: 'set-schema-ignored', fm: 'FM-34', file: R, find: `move('set-schema', t[k + 2].value, f.name);`, replace: `move('set-schema', f.schema, f.name);` },
  { id: 'security-not-recorded', fm: 'FM-35', file: R, find: 'attrs.security = t[k + 1].value;', replace: `attrs.security = 'invoker';` },
  { id: 'returns-null-on-null-input-not-strict', fm: 'FM-35', file: R, find: '    attrs.strict = true;\n    return k + 5;', replace: '    attrs.strict = false;\n    return k + 5;' },
  { id: 'returns-setof-dropped', fm: 'FM-35', file: R, find: "attrs.returns = `${setof ? 'setof ' : ''}${normalizeType(typeToks) ?? render(typeToks)}`;", replace: 'attrs.returns = `${normalizeType(typeToks) ?? render(typeToks)}`;' },
  { id: 'body-hash-wrong-input', fm: 'FM-35', file: R, find: 'attrs.bodySha256 = sha256(parts.length === 1 ? parts[0] : JSON.stringify(parts));', replace: 'attrs.bodySha256 = sha256(JSON.stringify(parts));' },
  { id: 'language-not-recorded', fm: 'FM-35', file: R, find: 'attrs.language = String(t[k + 1].value).toLowerCase();', replace: `attrs.language = 'sql';` },

  // ---- DO blocks
  { id: 'do-hidden-create-missed', fm: 'FM-40', file: R, find: `  if (W(x, 'create')) {`, replace: '  if (false) {' },
  { id: 'do-hidden-alter-missed', fm: 'FM-40', file: R, find: `if (W(x, 'alter') || W(x, 'drop')) {`, replace: `if (W(x, 'drop')) {` },
  { id: 'do-or-replace-missed', fm: 'FM-40', file: R, find: `if (W(seg[j], 'or') && W(seg[j + 1], 'replace')) j += 2;`, replace: '' },
  { id: 'do-routine-missed', fm: 'FM-40', file: R, find: `if (W(seg[j], 'function') || W(seg[j], 'procedure') || W(seg[j], 'routine')) {`, replace: `if (W(seg[j], 'function') || W(seg[j], 'procedure')) {` },
  { id: 'do-wrong-line', fm: 'FM-40', file: R, find: 'const where = (x) => ({ line: body.line + x.line - 1,', replace: 'const where = (x) => ({ line: body.line,' },
  { id: 'do-refusals-dropped', fm: 'FM-45', file: R, find: 'for (const draft of inspectDo(stmt)) this.refuse(file, draft, stmt.line);', replace: 'void inspectDo(stmt);' },
  { id: 'do-execute-missed', fm: 'FM-41', file: R, find: `if (W(x, 'execute') && !sawGrant) {`, replace: 'if (false) {' },
  { id: 'do-grant-flag-leaks-across-statements', fm: 'FM-41', file: R, find: '  for (const seg of segments) {\n    let sawGrant = false;', replace: '  let sawGrant = false;\n  for (const seg of segments) {' },
  { id: 'do-revoke-execute-flagged', fm: 'FM-42', file: R, find: `if (W(x, 'grant') || W(x, 'revoke')) sawGrant = true;`, replace: `if (W(x, 'grant')) sawGrant = true;` },
  { id: 'do-revoke-block-refused', fm: 'FM-42', file: R, find: `if (inner && inner.every((seg) => W(seg[0], 'grant') || W(seg[0], 'revoke'))) return [];`, replace: `if (inner && inner.every((seg) => W(seg[0], 'grant'))) return [];` },
  { id: 'do-shape-not-checked', fm: 'FM-43', file: R, find: `const shapeOk = core.length >= 2 && W(core[0], 'begin') && W(core[core.length - 1], 'end');`, replace: 'const shapeOk = core.length >= 2;' },
  { id: 'do-other-language-read', fm: 'FM-43', file: R, find: "if (lang !== 'plpgsql') return opaque(`language ${lang}`);", replace: '' },
  { id: 'do-unparseable-body-accepted', fm: 'FM-43', file: R, find: 'return opaque(`body does not parse: ${e.reason}`);', replace: 'return [];' },
  { id: 'do-regproc-hint-missed', fm: 'FM-44', file: R, find: `if (x.type === 'string' && P(bt[i + 1], '::') && (W(bt[i + 2], 'regproc') || W(bt[i + 2], 'regprocedure'))) hints.add(x.value);`, replace: '' },
  { id: 'do-ddl-name-hint-missed', fm: 'FM-44', file: R, find: `if (n) hints.add(n.parts.map(quoteIdent).join('.'));`, replace: '' },

  // ---- output and CLI
  { id: 'ledger-functions-unsorted', fm: 'FM-50', file: R, find: '    .sort((a, b) => compareText(a.signature, b.signature))\n', replace: '' },
  { id: 'ledger-keys-unsorted', fm: 'FM-50', file: R, find: 'for (const key of Object.keys(value).sort(compareText)) out[key] = canonical(value[key]);', replace: 'for (const key of Object.keys(value)) out[key] = canonical(value[key]);' },
  { id: 'ledger-hash-includes-locations', fm: 'FM-50', file: R, find: 'const state = functions.map(({ history, ...rest }) => rest);', replace: 'const state = functions;' },
  { id: 'ledger-hash-ignores-content', fm: 'FM-50', file: R, find: 'ledgerSha256: sha256(JSON.stringify(canonical(state))),', replace: 'ledgerSha256: sha256(JSON.stringify(state.map((f) => f.signature))),' },
  { id: 'ledger-file-hash-wrong', fm: 'FM-50', file: R, find: 'fileRecords.push({ dir: f.dir, path: f.path, sha256: sha256(f.text) });', replace: 'fileRecords.push({ dir: f.dir, path: f.path, sha256: sha256(f.path) });' },
  { id: 'cli-absolute-labels', fm: 'FM-50', file: C, find: String.raw`{ order: opts.order, onDuplicate: opts.onDuplicate, labels: opts.dirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '') || d) },`, replace: '{ order: opts.order, onDuplicate: opts.onDuplicate },' },
  { id: 'cli-refusals-exit-0', fm: 'FM-51', file: C, find: 'return ledger.refusals.length > 0 ? 1 : 0;', replace: 'return 0;' },
  { id: 'cli-replay-error-exit-1', fm: 'FM-51', file: C, find: '    io.stderr.write(`pg-history-replay: ${e.message}\\n`);\n    return 2;', replace: '    io.stderr.write(`pg-history-replay: ${e.message}\\n`);\n    return 1;' },
];

function occurrences(hay, needle) {
  let count = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) count++;
  return count;
}

const editsOf = (m) => m.edits ?? [{ file: m.file, find: m.find, replace: m.replace }];

function prepare(root, edit) {
  const path = join(root, ...edit.file.split('/'));
  const src = readFileSync(path, 'utf8');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const find = edit.find.replace(/\n/g, eol);
  return { path, src, find, replace: edit.replace.replace(/\n/g, eol), count: occurrences(src, find) };
}

function applyMutant(dir, m) {
  for (const edit of editsOf(m)) {
    const p = prepare(dir, edit);
    if (p.count !== 1) throw new Error(`mutant ${m.id}: snippet found ${p.count} times in ${edit.file}`);
    writeFileSync(p.path, p.src.replace(p.find, () => p.replace));
  }
}

function copyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'pg-history-replay-mutant-'));
  cpSync(ROOT, dir, {
    recursive: true,
    filter: (src) => !/^(artifacts|\.git|node_modules)(?:[\\/]|$)/.test(relative(ROOT, src)),
  });
  return dir;
}

function runSuite(dir) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=dot', TEST_FILE], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, output });
    });
  });
}

async function main() {
  const problems = [];
  const ids = new Set();
  for (const m of MUTANTS) {
    if (ids.has(m.id)) problems.push(`duplicate mutant id ${m.id}`);
    ids.add(m.id);
    for (const edit of editsOf(m)) {
      if (edit.find === edit.replace) problems.push(`mutant ${m.id} changes nothing`);
      const p = prepare(ROOT, edit);
      if (p.count !== 1) problems.push(`mutant ${m.id}: snippet found ${p.count} times in ${edit.file}`);
    }
  }
  if (problems.length) {
    console.error(`harness error:\n  ${problems.join('\n  ')}`);
    process.exitCode = 2;
    return;
  }

  const baseDir = copyRepo();
  const base = await runSuite(baseDir);
  rmSync(baseDir, { recursive: true, force: true });
  if (base.code !== 0) {
    console.error('baseline failed: the unmutated test suite does not pass\n' + base.output);
    process.exitCode = 2;
    return;
  }

  const results = new Array(MUTANTS.length);
  let next = 0;
  const workers = Math.max(1, Math.min(availableParallelism(), 8));
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= MUTANTS.length) return;
      const m = MUTANTS[i];
      const dir = copyRepo();
      try {
        applyMutant(dir, m);
        const r = await runSuite(dir);
        const killed = r.code !== 0;
        results[i] = { id: m.id, failureMode: m.fm, files: [...new Set(editsOf(m).map((e) => e.file))], killed, by: r.code === null ? 'timeout' : killed ? 'test failure' : 'survived' };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      process.stdout.write(results[i].killed ? '.' : 'S');
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));
  process.stdout.write('\n');

  const killed = results.filter((r) => r.killed).length;
  const fmCovered = [...new Set(results.map((r) => r.failureMode))].sort();
  for (const r of results) console.log(`${r.killed ? 'killed  ' : 'SURVIVED'}  ${r.failureMode}  ${r.id}`);
  console.log(`\n${killed}/${results.length} mutants killed (${((killed / results.length) * 100).toFixed(1)}%), failure modes exercised: ${fmCovered.join(', ')}`);

  mkdirSync(join(ROOT, 'artifacts'), { recursive: true });
  writeFileSync(
    join(ROOT, 'artifacts', 'mutation-report.json'),
    `${JSON.stringify({ tool: 'pg-history-replay', total: results.length, killed, score: killed / results.length, failureModes: fmCovered, mutants: results }, null, 2)}\n`,
  );
  process.exitCode = killed === results.length ? 0 : 1;
}

await main();
