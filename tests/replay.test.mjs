// Behaviour tests for pg-history-replay. Each block names the failure mode
// (FAILURE_MODES.md) it guards. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { splitStatements, tokenize, SqlLexError } from '../src/splitter.mjs';
import { replayFiles, replayHistory, planMigrations, ReplayError } from '../src/replay.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'src', 'cli.mjs');

/** Replay in-memory files given as { 'dir/path.sql': text } in the order written. */
function replay(files) {
  const list = Object.entries(files).map(([key, text]) => {
    const i = key.indexOf('/');
    return { dir: key.slice(0, i), path: key.slice(i + 1), text };
  });
  return replayFiles(list);
}
function fn(ledger, signature) {
  return ledger.functions.find((f) => f.signature === signature);
}
function sigs(ledger) {
  return ledger.functions.map((f) => f.signature);
}
function makeTree(files) {
  const base = mkdtempSync(join(tmpdir(), 'pg-history-replay-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(base, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return base;
}
const F = (name, body = 'SELECT 1', extra = '') => `CREATE FUNCTION ${name} RETURNS int LANGUAGE sql ${extra} AS $$ ${body} $$;`;

// ---------------------------------------------------------------- splitter
describe('splitter', () => {
  test('FM-01 semicolons inside literals and tagged dollar quotes', () => {
    const sql = "SELECT 'a;b'; SELECT E'c\\';d'; SELECT \"e;f\"; SELECT $fn$ x; $$ y; $fn$; SELECT 5";
    assert.equal(splitStatements(sql).length, 5);
  });
  test('FM-02 nested block comments', () => {
    const s = splitStatements('/* a /* b */ c; */ SELECT 1; /* tail */');
    assert.deepEqual(s.map((x) => x.text), ['SELECT 1']);
  });
  test('FM-03 trailing statement without semicolon', () => {
    const s = splitStatements('SELECT 1;\nSELECT 2 -- no semicolon\n');
    assert.equal(s.length, 2);
    assert.equal(s[1].terminated, false);
    assert.equal(s[1].line, 2);
  });
  test('FM-04 unterminated literals and comments throw', () => {
    for (const bad of ["SELECT 'x", 'SELECT $a$ x', 'SELECT /* x', 'SELECT "x']) assert.throws(() => tokenize(bad), SqlLexError, bad);
  });
  test('FM-04 unbalanced statement is flagged', () => {
    const s = splitStatements('SELECT (1');
    assert.equal(s[0].balanced, false);
  });
  test('FM-05 BEGIN ATOMIC bodies keep their semicolons', () => {
    const sql = 'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END; BEGIN; SELECT 3; COMMIT;';
    assert.deepEqual(splitStatements(sql).map((s) => s.tokens[0].value), ['create', 'begin', 'select', 'commit']);
  });
  test('DO blocks are one statement', () => {
    const sql = 'DO $$ BEGIN GRANT SELECT ON t TO anon; REVOKE ALL ON t FROM public; END $$; SELECT 1;';
    assert.equal(splitStatements(sql).length, 2);
  });
  test('FM-06 CRLF and LF line numbers agree', () => {
    const lf = 'SELECT 1;\n\nSELECT 2;';
    assert.deepEqual(splitStatements(lf.replace(/\n/g, '\r\n')).map((s) => s.line), [1, 3]);
  });
});

// ---------------------------------------------------------------- ordering
describe('ordering and folder precedence', () => {
  const listings = [
    { dir: 'base', files: ['003_c.sql', '001_a.sql'] },
    { dir: 'extra', files: ['002_b.sql', 'sub/000_z.sql'] },
  ];
  test('FM-10 FM-11 interleave merges by relative path, ties by folder order', () => {
    const plan = planMigrations(listings, { order: 'interleave' });
    assert.deepEqual(plan.files.map((f) => `${f.dir}/${f.path}`), ['base/001_a.sql', 'extra/002_b.sql', 'base/003_c.sql', 'extra/sub/000_z.sql']);
  });
  test('FM-11 concat runs folders in the order given', () => {
    const plan = planMigrations(listings, { order: 'concat' });
    assert.deepEqual(plan.files.map((f) => `${f.dir}/${f.path}`), ['base/001_a.sql', 'base/003_c.sql', 'extra/002_b.sql', 'extra/sub/000_z.sql']);
  });
  test('FM-10 code-unit order, not locale order', () => {
    const plan = planMigrations([{ dir: 'd', files: ['b.sql', 'B.sql', 'a.sql', '_x.sql', '10.sql', '9.sql'] }], {});
    assert.deepEqual(plan.files.map((f) => f.path), ['10.sql', '9.sql', 'B.sql', '_x.sql', 'a.sql', 'b.sql']);
  });
  test('FM-12 duplicate relative path is an error by default', () => {
    assert.throws(() => planMigrations([{ dir: 'a', files: ['001.sql'] }, { dir: 'b', files: ['001.sql'] }], {}), (e) => e instanceof ReplayError && e.code === 'DUPLICATE_MIGRATION' && /001\.sql/.test(e.message));
  });
  test('FM-12 last-wins keeps the later folder copy and lists the skipped one', () => {
    for (const order of ['interleave', 'concat']) {
      const plan = planMigrations([{ dir: 'a', files: ['001.sql', '002.sql'] }, { dir: 'b', files: ['001.sql'] }], { order, onDuplicate: 'last-wins' });
      assert.deepEqual(plan.files.map((f) => `${f.dir}/${f.path}`), order === 'interleave' ? ['b/001.sql', 'a/002.sql'] : ['a/002.sql', 'b/001.sql']);
      assert.deepEqual(plan.skipped, [{ dir: 'a', path: '001.sql', shadowedBy: 'b' }]);
    }
  });
  test('unknown options are rejected', () => {
    assert.throws(() => planMigrations(listings, { order: 'newest' }), ReplayError);
    assert.throws(() => planMigrations(listings, { onDuplicate: 'first' }), ReplayError);
  });
  test('FM-11 FM-12 replayHistory reads real folders with precedence', async () => {
    const base = makeTree({
      'core/001_create.sql': F('f()', 'SELECT 1'),
      'core/003_alter.sql': "ALTER FUNCTION f() SET search_path = '';",
      'overlay/002_replace.sql': `CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 2 $$;`,
      'overlay/001_create.sql': F('f()', 'SELECT 100'),
    });
    await assert.rejects(replayHistory([join(base, 'core'), join(base, 'overlay')]), (e) => e.code === 'DUPLICATE_MIGRATION');
    const led = await replayHistory([join(base, 'core'), join(base, 'overlay')], { onDuplicate: 'last-wins' });
    const f = fn(led, 'public.f()');
    assert.equal(f.bodySha256, createHash('sha256').update(' SELECT 2 ').digest('hex'));
    assert.deepEqual(f.config, { search_path: [''] });
    assert.deepEqual(led.skipped.map((s) => s.path), ['001_create.sql']);
    await assert.rejects(replayHistory([join(base, 'missing')]), (e) => e.code === 'MISSING_DIRECTORY');
  });
});

// ---------------------------------------------------------------- function identity
describe('function identity', () => {
  test('FM-20 type aliases resolve to one function', () => {
    const led = replay({
      'm/001.sql': F('f(a int, b varchar(10), c bool, d timestamptz, e float8, g int[])'),
      'm/002.sql': "ALTER FUNCTION public.f(integer, character varying, boolean, timestamp with time zone, double precision, integer[]) SET work_mem = '64MB';",
    });
    assert.deepEqual(sigs(led), ['public.f(integer, character varying, boolean, timestamp with time zone, double precision, integer[])']);
    assert.deepEqual(led.functions[0].config, { work_mem: ['64MB'] });
    assert.deepEqual(led.warnings, []);
  });
  test('FM-21 OUT arguments, names and defaults are not identity', () => {
    const led = replay({
      'm/001.sql': 'CREATE FUNCTION f(IN a int DEFAULT 1, OUT b text, inout c bigint = 5, VARIADIC d text[] DEFAULT \'{}\') LANGUAGE sql AS $$ SELECT 1 $$;',
      'm/002.sql': 'ALTER FUNCTION f(int, int8, text[]) STABLE;',
    });
    assert.deepEqual(sigs(led), ['public.f(integer, bigint, text[])']);
    assert.equal(led.functions[0].volatility, 'stable');
  });
  test('FM-22 schemas and quoted names', () => {
    const led = replay({
      'm/001.sql': [F('"App"."Fn"()'), F('app.f()'), F('f()')].join('\n'),
      'm/002.sql': 'ALTER FUNCTION app.f() IMMUTABLE;',
    });
    assert.deepEqual(sigs(led), ['"App"."Fn"()', 'app.f()', 'public.f()']);
    assert.equal(fn(led, 'app.f()').volatility, 'immutable');
    assert.equal(fn(led, 'public.f()').volatility, 'volatile');
  });
  test('FM-23 unreadable argument type is a refusal', () => {
    const led = replay({ 'm/001.sql': 'SELECT 1;\nCREATE FUNCTION f(a t.col%TYPE) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;' });
    assert.deepEqual(led.refusals.map((r) => [r.code, r.file, r.line]), [['UNREADABLE_SIGNATURE', 'm/001.sql', 2]]);
    assert.deepEqual(sigs(led), []);
  });
});

// ---------------------------------------------------------------- replay semantics
describe('replay semantics', () => {
  test('FM-30 FM-31 FM-33 CREATE -> ALTER SET -> DROP -> RECREATE', () => {
    const led = replay({
      'm/001_create.sql': F('app.f(a int)', 'SELECT a', 'SECURITY DEFINER STABLE'),
      'm/002_alter.sql': "ALTER FUNCTION app.f(integer) SET search_path = pg_catalog, pg_temp;\nALTER FUNCTION app.f(int) SET statement_timeout TO '5s';",
      'm/003_drop.sql': 'DROP FUNCTION app.f(int);',
      'm/004_recreate.sql': F('app.f(a int)', 'SELECT a + 1'),
    });
    const f = fn(led, 'app.f(integer)');
    assert.deepEqual(f.config, {});
    assert.equal(f.security, 'invoker');
    assert.equal(f.volatility, 'volatile');
    assert.equal(f.bodySha256, createHash('sha256').update(' SELECT a + 1 ').digest('hex'));
    assert.deepEqual(f.history.map((h) => `${h.op}@${h.file}:${h.line}`), ['create@m/004_recreate.sql:1']);
    assert.deepEqual(led.refusals, []);
  });
  test('FM-31 the state between steps (no DROP)', () => {
    const led = replay({
      'm/001.sql': F('app.f(a int)', 'SELECT a', 'SECURITY DEFINER STABLE'),
      'm/002.sql': "ALTER FUNCTION app.f(integer) SET search_path = pg_catalog, pg_temp;\nALTER FUNCTION app.f(int) SET statement_timeout TO '5s';",
    });
    const f = fn(led, 'app.f(integer)');
    assert.deepEqual(f.config, { search_path: ['pg_catalog', 'pg_temp'], statement_timeout: ['5s'] });
    assert.equal(f.security, 'definer');
    assert.equal(f.volatility, 'stable');
    assert.deepEqual(f.history.map((h) => h.op), ['create', 'alter', 'alter']);
  });
  test('FM-30 CREATE OR REPLACE drops earlier SET clauses and attributes', () => {
    const led = replay({
      'm/001.sql': F('f()', 'SELECT 1', "SECURITY DEFINER SET search_path = '' IMMUTABLE STRICT LEAKPROOF PARALLEL SAFE"),
      'm/002.sql': 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;',
    });
    const f = fn(led, 'public.f()');
    assert.deepEqual([f.security, f.volatility, f.strict, f.leakproof, f.parallel, f.config], ['invoker', 'volatile', false, false, 'unsafe', {}]);
    assert.deepEqual(f.history.map((h) => h.op), ['create', 'replace']);
  });
  test('FM-35 attributes are read from CREATE', () => {
    const led = replay({
      'm/001.sql': "CREATE FUNCTION f(a int) RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER IMMUTABLE RETURNS NULL ON NULL INPUT LEAKPROOF PARALLEL RESTRICTED COST 10 SET search_path TO public, 'pg_temp' AS 'BEGIN RETURN; END';",
      'm/002.sql': "CREATE PROCEDURE p(a int) LANGUAGE sql EXTERNAL SECURITY DEFINER BEGIN ATOMIC INSERT INTO t VALUES (a); END;",
      'm/003.sql': 'CREATE FUNCTION g() RETURNS TABLE (id int, name text) LANGUAGE sql CALLED ON NULL INPUT RETURN 1;',
    });
    const f = fn(led, 'public.f(integer)');
    assert.deepEqual(
      [f.kind, f.returns, f.language, f.security, f.volatility, f.strict, f.leakproof, f.parallel, f.config],
      ['function', 'setof text', 'plpgsql', 'definer', 'immutable', true, true, 'restricted', { search_path: ['public', 'pg_temp'] }],
    );
    assert.equal(f.bodySha256, createHash('sha256').update('BEGIN RETURN; END').digest('hex'));
    const p = fn(led, 'public.p(integer)');
    assert.deepEqual([p.kind, p.returns, p.security], ['procedure', null, 'definer']);
    assert.match(p.bodySha256, /^[0-9a-f]{64}$/);
    const g = fn(led, 'public.g()');
    assert.equal(g.returns, 'table(id integer, name text)');
    assert.equal(g.strict, false);
  });
  test('FM-31 TO DEFAULT, RESET, RESET ALL, FROM CURRENT and several actions per statement', () => {
    const led = replay({
      'm/001.sql': F('f()', 'SELECT 1', "SET search_path = '' SET work_mem = '1MB' SET lock_timeout = '1s'"),
      'm/002.sql': 'ALTER FUNCTION f() SET work_mem TO DEFAULT;',
      'm/003.sql': 'ALTER FUNCTION f() RESET lock_timeout SET "Statement_Timeout" FROM CURRENT SECURITY DEFINER IMMUTABLE;',
    });
    const f = fn(led, 'public.f()');
    assert.deepEqual(f.config, { search_path: [''], statement_timeout: 'FROM CURRENT' });
    assert.equal(f.security, 'definer');
    assert.equal(f.volatility, 'immutable');
    const all = replay({ 'm/001.sql': F('f()', 'SELECT 1', "SET search_path = '' SET work_mem = '1MB'"), 'm/002.sql': 'ALTER FUNCTION f() RESET ALL;' });
    assert.deepEqual(fn(all, 'public.f()').config, {});
  });
  test('FM-35 ALTER changes attributes', () => {
    const led = replay({
      'm/001.sql': F('f()', 'SELECT 1', 'SECURITY DEFINER IMMUTABLE STRICT LEAKPROOF'),
      'm/002.sql': 'ALTER FUNCTION f() SECURITY INVOKER VOLATILE CALLED ON NULL INPUT NOT LEAKPROOF PARALLEL SAFE OWNER TO app_owner;',
    });
    const f = fn(led, 'public.f()');
    assert.deepEqual([f.security, f.volatility, f.strict, f.leakproof, f.parallel, f.owner], ['invoker', 'volatile', false, false, 'safe', 'app_owner']);
  });
  test('FM-32 ALTER without arguments: unique applies, ambiguous warns and changes nothing', () => {
    const uniq = replay({ 'm/001.sql': F('f(a int)'), 'm/002.sql': 'ALTER FUNCTION f STABLE;' });
    assert.equal(fn(uniq, 'public.f(integer)').volatility, 'stable');
    const amb = replay({ 'm/001.sql': [F('f(a int)'), F('f(a text)')].join('\n'), 'm/002.sql': 'ALTER FUNCTION f STABLE;' });
    assert.deepEqual(amb.functions.map((x) => x.volatility), ['volatile', 'volatile']);
    assert.deepEqual(amb.warnings.map((w) => [w.code, w.file, w.line]), [['AMBIGUOUS_REFERENCE', 'm/002.sql', 1]]);
  });
  test('FM-32 ALTER of an unknown function warns', () => {
    const led = replay({ 'm/001.sql': "ALTER FUNCTION ext.f(int) SET search_path = '';" });
    assert.deepEqual(led.functions, []);
    assert.deepEqual(led.warnings.map((w) => w.code), ['UNKNOWN_FUNCTION']);
  });
  test('FM-33 DROP forms', () => {
    const led = replay({
      'm/001.sql': [F('a()'), F('b(x int)'), F('c(x int)'), F('c(x text)'), F('d()'), F('s.e()'), F('s.e2()')].join('\n'),
      'm/002.sql': 'DROP FUNCTION IF EXISTS a(), b, nope();\nDROP FUNCTION c;\nDROP ROUTINE d();\nDROP SCHEMA IF EXISTS s CASCADE;\nDROP FUNCTION IF EXISTS zzz;',
    });
    assert.deepEqual(sigs(led), ['public.c(integer)', 'public.c(text)']);
    assert.deepEqual(led.warnings.map((w) => w.code), ['AMBIGUOUS_REFERENCE']);
  });
  test('FM-33 DROP of a missing function without IF EXISTS warns', () => {
    const led = replay({ 'm/001.sql': 'DROP FUNCTION gone(int);' });
    assert.deepEqual(led.warnings.map((w) => w.code), ['UNKNOWN_FUNCTION']);
  });
  test('FM-34 RENAME TO and SET SCHEMA keep state', () => {
    const led = replay({
      'm/001.sql': F('f(a int)', 'SELECT 1', 'SECURITY DEFINER'),
      'm/002.sql': 'ALTER FUNCTION f(int) RENAME TO g;\nALTER FUNCTION g(int) SET SCHEMA app;\nALTER ROUTINE app.g(int) SET search_path = app;',
    });
    assert.deepEqual(sigs(led), ['app.g(integer)']);
    const g = led.functions[0];
    assert.equal(g.security, 'definer');
    assert.deepEqual(g.config, { search_path: ['app'] });
    assert.deepEqual(g.history.map((h) => h.op), ['create', 'rename', 'set-schema', 'alter']);
  });
  test('duplicate CREATE without OR REPLACE warns', () => {
    const led = replay({ 'm/001.sql': [F('f()'), F('f()', 'SELECT 2')].join('\n') });
    assert.deepEqual(led.warnings.map((w) => [w.code, w.line]), [['DUPLICATE_CREATE', 2]]);
  });
  test('CREATE EXTENSION is listed as a blind spot', () => {
    const led = replay({ 'm/001.sql': 'CREATE EXTENSION IF NOT EXISTS pgcrypto;' });
    assert.deepEqual(led.warnings.map((w) => w.code), ['EXTENSION_NOT_TRACKED']);
  });
  test('FM-03 trailing statement without semicolon is captured', () => {
    const led = replay({ 'm/001.sql': 'SELECT 1;\nCREATE FUNCTION tail() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$\n-- end of file' });
    assert.deepEqual(sigs(led), ['public.tail()']);
    assert.deepEqual(led.refusals, []);
  });
  test('FM-04 truncated or unlexable file is a refusal', () => {
    const led = replay({ 'm/001.sql': F('ok()'), 'm/002.sql': "SELECT 1;\nCREATE FUNCTION f() RETURNS int AS 'oops", 'm/003.sql': 'CREATE FUNCTION g( RETURNS int' });
    assert.deepEqual(led.refusals.map((r) => [r.code, r.file, r.line]), [['LEX_ERROR', 'm/002.sql', 2], ['UNTERMINATED_STATEMENT', 'm/003.sql', 1]]);
    assert.deepEqual(sigs(led), ['public.ok()']);
  });
  test('FM-13 newest file is not the answer: in-place rewrites across folders', () => {
    // A loader that reads the newest file containing CREATE FUNCTION f would
    // take overlay/005 (SELECT 5, no settings). Replay gives core/006's
    // settings on top of overlay/005's body, then core/007's drop and
    // overlay/008's recreate of g only.
    const led = replay({
      'core/001.sql': F('f()', 'SELECT 1', "SECURITY DEFINER SET search_path = ''") + '\n' + F('g()', 'SELECT 1'),
      'overlay/005.sql': 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 5 $$;',
      'core/006.sql': 'ALTER FUNCTION f() SET search_path = pg_catalog;',
      'core/007.sql': 'DROP FUNCTION g();',
      'overlay/008.sql': F('g()', 'SELECT 8', 'STABLE'),
    });
    const f = fn(led, 'public.f()');
    assert.equal(f.bodySha256, createHash('sha256').update(' SELECT 5 ').digest('hex'));
    assert.deepEqual(f.config, { search_path: ['pg_catalog'] });
    assert.deepEqual(f.history.map((h) => h.file), ['core/001.sql', 'overlay/005.sql', 'core/006.sql']);
    const g = fn(led, 'public.g()');
    assert.equal(g.volatility, 'stable');
    assert.deepEqual(g.history.map((h) => h.file), ['overlay/008.sql']);
  });
});

// ---------------------------------------------------------------- DO blocks and EXECUTE
describe('DO blocks', () => {
  const ACCEPTED = [
    'DO $$ BEGIN GRANT SELECT ON t TO anon; END $$;',
    'DO $$BEGIN GRANT EXECUTE ON FUNCTION public.f(int) TO anon; REVOKE ALL ON t FROM public; END$$;',
    'do $body$\n  begin\n    -- grants only\n    grant usage on schema app to authenticated;\n    /* and a revoke */ revoke execute on all functions in schema app from public;\n  end;\n$body$;',
    'DO LANGUAGE plpgsql $$ BEGIN GRANT SELECT ON "weird;name" TO anon; END $$;',
    'DO $$ BEGIN GRANT SELECT ON t TO anon; END $$ LANGUAGE plpgsql;',
    "DO 'BEGIN GRANT SELECT ON t TO anon; END';",
    'DO $$ BEGIN END $$;',
    'DO $$ BEGIN GRANT SELECT ON t TO anon END $$;',
  ];
  for (const sql of ACCEPTED) {
    test(`FM-42 accepts literal GRANT/REVOKE block: ${sql.replace(/\n/g, ' ')}`, () => {
      const led = replay({ 'm/001.sql': F('f(a int)'), 'm/002.sql': sql });
      assert.deepEqual(led.refusals, []);
      assert.deepEqual(sigs(led), ['public.f(integer)']);
    });
  }

  // Every variant must be refused with the right code, at the line of the
  // hidden statement, and must leave the ledger exactly as before.
  const HIDDEN = [
    ['DO $$ BEGIN CREATE FUNCTION g() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN create or replace function f(a int) returns int language sql as $f$ select 2 $f$; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN Create /* sneaky */ Or -- comment\n Replace Function f(a int) RETURNS int LANGUAGE sql AS $f$ SELECT 2 $f$; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN CREATE PROCEDURE p() LANGUAGE sql AS $f$ SELECT 1 $f$; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ["DO $$ BEGIN ALTER FUNCTION f(int) SET search_path = ''; END $$;", 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN ALTER ROUTINE f(int) SECURITY DEFINER; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN ALTER PROCEDURE p() RENAME TO q; END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN DROP FUNCTION f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN DROP FUNCTION IF EXISTS f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN DROP PROCEDURE IF EXISTS p(); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN DROP ROUTINE f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ["DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'g') THEN CREATE FUNCTION g() RETURNS int LANGUAGE sql AS 'SELECT 1'; END IF; END $$;", 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ DECLARE n int; BEGIN DROP FUNCTION f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ <<outer>> BEGIN BEGIN DROP FUNCTION f(int); END; END outer $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN GRANT SELECT ON t TO anon; DROP FUNCTION f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN PERFORM 1; EXCEPTION WHEN others THEN DROP FUNCTION f(int); END $$;', 'HIDDEN_FUNCTION_DDL'],
    ["DO LANGUAGE plpgsql 'BEGIN DROP FUNCTION f(int); END';", 'HIDDEN_FUNCTION_DDL'],
    ["DO E'BEGIN DROP FUNCTION f(int); END';", 'HIDDEN_FUNCTION_DDL'],
    ['DO $$ BEGIN EXECUTE \'DROP FUNCTION f(int)\'; END $$;', 'DYNAMIC_EXECUTE'],
    ["DO $$ BEGIN EXECUTE format('ALTER FUNCTION %s SET search_path = %L', 'public.f(int)'::regprocedure, ''); END $$;", 'DYNAMIC_EXECUTE'],
    ['DO $$ BEGIN execute $q$ create function g() returns int language sql as $f$ select 1 $f$ $q$; END $$;', 'DYNAMIC_EXECUTE'],
    ["DO $$ DECLARE r record; BEGIN FOR r IN EXECUTE 'SELECT 1' LOOP END LOOP; END $$;", 'DYNAMIC_EXECUTE'],
    ["DO $$ BEGIN IF true THEN EXECUTE 'SELECT 1'; END IF; END $$;", 'DYNAMIC_EXECUTE'],
    ["DO $$ BEGIN GRANT SELECT ON t TO anon; EXECUTE 'GRANT SELECT ON t TO anon'; END $$;", 'DYNAMIC_EXECUTE'],
    ["DO $$ BEGIN Execute 'x'; END $$;", 'DYNAMIC_EXECUTE'],
    ['DO $$ BEGIN PERFORM pg_sleep(0); END $$;', 'OPAQUE_DO_BLOCK'],
    ["DO $$ BEGIN RAISE NOTICE 'CREATE FUNCTION is only text'; END $$;", 'OPAQUE_DO_BLOCK'],
    ['DO $$ DECLARE n int; BEGIN GRANT SELECT ON t TO anon; END $$;', 'OPAQUE_DO_BLOCK'],
    ["DO $$ BEGIN IF true THEN GRANT SELECT ON t TO anon; END IF; END $$;", 'OPAQUE_DO_BLOCK'],
    ['DO LANGUAGE plpython3u $$ plpy.execute("SELECT 1") $$;', 'OPAQUE_DO_BLOCK'],
    ['DO $$ BEGIN GRANT SELECT ON t TO anon; $$;', 'OPAQUE_DO_BLOCK'],
    ["DO $$ BEGIN SELECT 'unterminated; END $$;", 'OPAQUE_DO_BLOCK'],
  ];
  for (const [sql, code] of HIDDEN) {
    test(`FM-40 FM-41 FM-43 FM-45 refuses ${code}: ${sql.replace(/\n/g, ' ')}`, () => {
      const before = replay({ 'm/001.sql': F('f(a int)', 'SELECT 1') });
      const led = replay({ 'm/001.sql': F('f(a int)', 'SELECT 1'), 'm/002.sql': `SELECT 0;\n\n${sql}` });
      assert.ok(led.refusals.length >= 1, 'must refuse');
      assert.ok(led.refusals.some((r) => r.code === code), `expected ${code}, got ${led.refusals.map((r) => r.code)}`);
      for (const r of led.refusals) {
        assert.equal(r.file, 'm/002.sql');
        assert.ok(r.line >= 3, `line ${r.line}`);
        assert.equal(r.statementLine, 3);
      }
      assert.equal(led.ledgerSha256, before.ledgerSha256, 'refused DDL must not change the ledger');
    });
  }

  test('FM-40 refusal points at the line of the hidden statement', () => {
    const sql = 'SELECT 1;\nDO $$\nBEGIN\n  GRANT SELECT ON t TO anon;\n  DROP FUNCTION f(int);\nEND\n$$;';
    const led = replay({ 'm/001.sql': sql });
    assert.deepEqual(led.refusals.map((r) => [r.code, r.line, r.column, r.statementLine]), [['HIDDEN_FUNCTION_DDL', 5, 3, 2]]);
    assert.match(led.refusals[0].excerpt, /DROP FUNCTION f/);
  });
  test('FM-44 hints name hidden and regproc functions', () => {
    const sql = "DO $$ BEGIN DROP FUNCTION app.f(int); EXECUTE format('ALTER FUNCTION %s OWNER TO x', 'public.g(integer)'::regprocedure); PERFORM 'h'::regproc; END $$;";
    const led = replay({ 'm/001.sql': sql });
    const hints = [...new Set(led.refusals.flatMap((r) => r.functionHints))].sort();
    assert.deepEqual(hints, ['app.f', 'h', 'public.g(integer)']);
  });
  test('FM-41 every hazard in one block is reported', () => {
    const sql = "DO $$ BEGIN CREATE FUNCTION a() RETURNS int AS 'SELECT 1' LANGUAGE sql; EXECUTE 'x'; DROP FUNCTION b(); END $$;";
    const led = replay({ 'm/001.sql': sql });
    assert.deepEqual(led.refusals.map((r) => r.code), ['HIDDEN_FUNCTION_DDL', 'DYNAMIC_EXECUTE', 'HIDDEN_FUNCTION_DDL']);
  });
  test('top-level EXECUTE of a prepared statement is not a DO block', () => {
    const led = replay({ 'm/001.sql': 'PREPARE q AS SELECT 1;\nEXECUTE q;' });
    assert.deepEqual(led.refusals, []);
  });
});

// ---------------------------------------------------------------- ledger output
describe('ledger', () => {
  const files = {
    'a/001.sql': F('f(a int)', 'SELECT 1', "SET search_path = ''"),
    'a/002.sql': F('app.g()', 'SELECT 2'),
  };
  test('FM-50 hash ignores folder and file names but not content', () => {
    const one = replay(files);
    const renamed = replay({ 'zzz/100.sql': files['a/001.sql'], 'zzz/200.sql': files['a/002.sql'] });
    assert.equal(one.ledgerSha256, renamed.ledgerSha256);
    const changed = replay({ ...files, 'a/002.sql': F('app.g()', 'SELECT 3') });
    assert.notEqual(one.ledgerSha256, changed.ledgerSha256);
    const altered = replay({ ...files, 'a/003.sql': 'ALTER FUNCTION f(int) STABLE;' });
    assert.notEqual(one.ledgerSha256, altered.ledgerSha256);
    assert.match(one.ledgerSha256, /^[0-9a-f]{64}$/);
  });
  test('FM-50 functions sorted by signature and keys sorted', () => {
    const led = replay({ 'a/001.sql': [F('z()'), F('a.b()'), F('m()')].join('\n') });
    assert.deepEqual(sigs(led), ['a.b()', 'public.m()', 'public.z()']);
    const keys = Object.keys(led.functions[0]);
    assert.deepEqual(keys, [...keys].sort());
  });
  test('FM-50 files carry their own sha256', () => {
    const led = replay(files);
    assert.deepEqual(led.files.map((f) => [f.dir, f.path]), [['a', '001.sql'], ['a', '002.sql']]);
    assert.equal(led.files[0].sha256, createHash('sha256').update(files['a/001.sql']).digest('hex'));
  });
});

// ---------------------------------------------------------------- E2E through the CLI
function runCli(args, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd });
}

const E2E = {
  'db/migrations/20260101000000_init.sql': [
    'CREATE SCHEMA app;',
    'CREATE FUNCTION app.current_owner(p_id bigint) RETURNS uuid',
    '  LANGUAGE sql STABLE SECURITY DEFINER',
    '  AS $fn$ SELECT owner FROM app.items WHERE id = p_id; $fn$;',
    'CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;',
    'DO $$ BEGIN GRANT EXECUTE ON FUNCTION app.current_owner(bigint) TO authenticated; END $$;',
    '',
  ].join('\n'),
  'db/migrations/20260102000000_harden.sql': [
    "ALTER FUNCTION app.current_owner(int8) SET search_path = pg_catalog, pg_temp;",
    'CREATE OR REPLACE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$',
  ].join('\n'),
  'db/test-fixtures/20260101500000_helpers.sql': 'CREATE FUNCTION app.make_item(n int DEFAULT 1) RETURNS int LANGUAGE sql AS $$ SELECT n $$;\n',
  'db/test-fixtures/20260103000000_cleanup.sql': 'DROP FUNCTION app.make_item(integer);\nCREATE FUNCTION app.make_item(n int, label text) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT n $$;\n',
  'bad/001.sql': [
    'CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;',
    'DO $$',
    'BEGIN',
    "  EXECUTE format('ALTER FUNCTION %s SET search_path = public', 'public.f()'::regprocedure);",
    'END $$;',
  ].join('\n'),
};

describe('end-to-end CLI', () => {
  const base = makeTree(E2E);

  test('FM-50 FM-51 ledger artifact is repeatable and matches the golden file', () => {
    const outDir = join(ROOT, 'artifacts');
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, 'e2e-ledger.json');
    const r1 = runCli(['replay', 'db/migrations', 'db/test-fixtures', '--output', out], base);
    assert.equal(r1.status, 0, r1.stderr);
    const first = readFileSync(out, 'utf8');
    const r2 = runCli(['replay', 'db/migrations', 'db/test-fixtures'], base);
    assert.equal(r2.status, 0);
    assert.equal(r2.stdout, first);
    const led = JSON.parse(first);
    assert.deepEqual(led.functions.map((f) => f.signature), ['app.current_owner(bigint)', 'app.make_item(integer, text)', 'app.touch()']);
    assert.deepEqual(led.files.map((f) => `${f.dir}/${f.path}`), [
      'db/migrations/20260101000000_init.sql',
      'db/test-fixtures/20260101500000_helpers.sql',
      'db/migrations/20260102000000_harden.sql',
      'db/test-fixtures/20260103000000_cleanup.sql',
    ]);
    assert.deepEqual(led.functions[0].config, { search_path: ['pg_catalog', 'pg_temp'] });
    assert.deepEqual(led.refusals, []);
    const golden = join(ROOT, 'tests', 'golden', 'e2e-ledger.json');
    if (process.env.UPDATE_GOLDEN === '1') {
      mkdirSync(dirname(golden), { recursive: true });
      writeFileSync(golden, first);
    }
    assert.equal(first, readFileSync(golden, 'utf8'), 'golden ledger changed; rerun with UPDATE_GOLDEN=1 and review the diff');
    writeFileSync(join(outDir, 'e2e-ledger.sha256'), `${createHash('sha256').update(first).digest('hex')}  e2e-ledger.json\nledgerSha256 ${led.ledgerSha256}\n`);
  });

  test('FM-11 concat order changes the plan', () => {
    const r = runCli(['replay', 'db/migrations', 'db/test-fixtures', '--order', 'concat'], base);
    assert.equal(r.status, 0, r.stderr);
    const led = JSON.parse(r.stdout);
    assert.deepEqual(led.files.map((f) => f.path), ['20260101000000_init.sql', '20260102000000_harden.sql', '20260101500000_helpers.sql', '20260103000000_cleanup.sql']);
    assert.equal(led.order, 'concat');
  });

  test('FM-51 refusals exit 1 and still print the ledger', () => {
    const r = runCli(['replay', 'bad'], base);
    assert.equal(r.status, 1);
    const led = JSON.parse(r.stdout);
    assert.deepEqual(led.refusals.map((x) => [x.code, x.file, x.line, x.functionHints]), [['DYNAMIC_EXECUTE', 'bad/001.sql', 4, ['public.f()']]]);
    assert.match(r.stderr, /bad\/001\.sql:4/);
  });

  test('FM-51 usage, missing folders and duplicates exit 2', () => {
    assert.equal(runCli(['replay'], base).status, 2);
    assert.equal(runCli(['nope', 'db/migrations'], base).status, 2);
    assert.equal(runCli(['replay', 'missing'], base).status, 2);
    assert.equal(runCli(['replay', 'db/migrations', '--order', 'newest'], base).status, 2);
    assert.equal(runCli(['replay', 'db/migrations', '--bogus'], base).status, 2);
    const dup = runCli(['replay', 'db/migrations', 'db/migrations'], base);
    assert.equal(dup.status, 2);
    assert.match(dup.stderr, /DUPLICATE_MIGRATION/);
    assert.equal(runCli(['replay', 'db/migrations', 'db/migrations', '--on-duplicate', 'last-wins'], base).status, 0);
  });
});

// ---------------------------------------------------------------- repository hygiene
describe('repository hygiene', () => {
  test('no en or em dashes and no absolute user paths', () => {
    const banned = [/\u2013/, /\u2014/, /[A-Za-z]:\\Users\\/];
    const skip = new Set(['node_modules', '.git', 'artifacts']);
    const bad = [];
    (function walk(dir) {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        const text = readFileSync(p, 'utf8');
        for (const re of banned) if (re.test(text)) bad.push(`${relative(ROOT, p)} ${re}`);
      }
    })(ROOT);
    assert.deepEqual(bad, []);
  });
  test('package has no dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.ok(existsSync(join(ROOT, 'LICENSE')));
  });
});
