# Failure modes

Written before any code. Each entry names a way the replayer could report a
function state that differs from what the migrations really produce, and the
behaviour that guards against it. `tests/mutation-test.mjs` reintroduces the
guarded failures one at a time and requires the test suite to catch each.

The dangerous direction is a **silent wrong ledger**: the replay finishes,
reports no refusal, and the ledger does not match the database. Whenever the
replayer cannot be sure, it emits a refusal and the CLI exits non-zero
("fail closed").

## Splitting

- **FM-01 Statement boundary inside a literal.** A `;` inside `'...'`,
  `E'...'`, `"..."` or a `$tag$` body must not end the statement. A dollar
  quote closes only on its own tag, so `$fn$ ... $$ ... $fn$` is one body.
- **FM-02 Nested block comments.** `/* a /* b */ c; */` is one comment.
- **FM-03 Trailing statement without `;`.** The last statement in a file is
  still replayed.
- **FM-04 Truncated file.** A file that ends inside a string, comment or
  dollar quote, or with an unbalanced `(` or `BEGIN ATOMIC`, must be a
  refusal, not a partial replay.
- **FM-05 `BEGIN ATOMIC` bodies** contain `;` that must not split the
  `CREATE FUNCTION`, including `CASE ... END` inside them. A top-level
  `BEGIN;` transaction is not a body.
- **FM-06 CRLF files** report the same line numbers as LF files.

## Ordering

- **FM-10 Wrong order within a folder.** Files run in code-unit order of
  their forward-slash relative paths, never in file system order.
- **FM-11 Wrong order across folders.** `interleave` (default) merges all
  folders by relative path, ties broken by folder order; `concat` runs each
  folder in full, in the order given.
- **FM-12 Same migration in two folders.** By default this is an error. With
  `--on-duplicate last-wins` the copy in the later folder replaces the
  earlier one, and the ledger lists the skipped file.
- **FM-13 Newest file wins.** Reading only the newest file that mentions a
  function misses later `ALTER FUNCTION` and `DROP FUNCTION` statements and
  in-place rewrites. The ledger must equal a full replay.

## Function identity

- **FM-20 Type aliases.** `f(int)`, `f(int4)` and `f(integer)` are one
  function; so are `varchar(10)` and `character varying`, `bool` and
  `boolean`, `timestamptz` and `timestamp with time zone`.
- **FM-21 OUT arguments** are not part of the identity; argument names and
  defaults are not either.
- **FM-22 Schemas.** Unqualified names resolve to the default schema
  (`public`); `"App"."Fn"` keeps its case; `app.f` and `public.f` differ.
- **FM-23 Unreadable signature.** An argument type the replayer cannot
  normalise (such as `t.col%TYPE`) is a refusal, not a guess.

## Replay semantics

- **FM-30 CREATE OR REPLACE** replaces the whole definition, including every
  `SET` clause; attributes do not carry over from the earlier version.
- **FM-31 ALTER FUNCTION ... SET** adds or changes one setting; `TO DEFAULT`
  and `RESET` remove it; `RESET ALL` removes all; `FROM CURRENT` is recorded
  as such. Several actions in one statement all apply, in order.
- **FM-32 ALTER without an argument list** applies to the only function of
  that name; when several overloads exist PostgreSQL rejects it, and so does
  the replay (warning, no change).
- **FM-33 DROP FUNCTION** removes the function (several names per statement,
  `IF EXISTS`, without arguments when unique); a later CREATE starts from a
  clean state. `DROP SCHEMA ... CASCADE` removes the schema's functions.
- **FM-34 RENAME TO and SET SCHEMA** move the function and keep its state.
- **FM-35 Attributes.** `SECURITY DEFINER`, volatility, `STRICT`,
  `LEAKPROOF`, `PARALLEL`, language, return type and body hash are recorded
  from CREATE and updated by ALTER.

## Hidden and dynamic DDL (refusals)

- **FM-40 Function DDL hidden in a DO block.** Any `CREATE [OR REPLACE]
  FUNCTION|PROCEDURE`, `ALTER FUNCTION|PROCEDURE|ROUTINE` or `DROP
  FUNCTION|PROCEDURE|ROUTINE` inside a `DO` body, in any letter case, with
  comments between the words, inside `IF`, nested blocks, labels, `DECLARE`
  sections or exception handlers, must produce a refusal naming the file and
  the line of the hidden statement.
- **FM-41 Dynamic SQL.** `EXECUTE` in a `DO` body (`EXECUTE 'literal'`,
  `EXECUTE format(...)`, `RETURN QUERY EXECUTE`, `FOR ... IN EXECUTE`) must
  produce a refusal, whatever the string contains.
- **FM-42 Literal GRANT/REVOKE blocks are accepted.** A `DO` body that is
  `BEGIN`, then only `GRANT` and `REVOKE` statements (including `GRANT
  EXECUTE ON FUNCTION`), then `END`, produces no refusal and changes no
  function.
- **FM-43 Anything else in a DO block** (a `DECLARE`, an `IF`, a
  `PERFORM`, another language) is a refusal (`OPAQUE_DO_BLOCK`): the
  replayer cannot prove it leaves functions alone.
- **FM-44 Refusal names the function when it can.** Names after hidden DDL
  keywords and `'schema.fn'::regproc` or `::regprocedure` casts in the
  refused block are listed as hints.
- **FM-45 Refused DDL never changes the ledger.** Function state is exactly
  what the literal top-level statements produce.

## Output

- **FM-50 Non-deterministic ledger.** Functions are sorted by signature,
  objects are written with sorted keys, no timestamps or absolute paths;
  `ledgerSha256` covers only the function state, so renaming a folder or a
  file does not change it, while any change to a function does.
- **FM-51 Exit code hides refusals.** Exit 0 only with no refusals; 1 with
  refusals; 2 for usage errors, missing folders and duplicate migrations.

## Known blind spots (not guarded)

- Functions created by `CREATE EXTENSION`, by calling another function or
  procedure (`SELECT f()`, `CALL p()`), or by a migration tool outside SQL,
  are not seen. `CREATE EXTENSION` is listed as a warning.
- `ALTER FUNCTION ... OWNER TO` is recorded; privileges (`GRANT EXECUTE`)
  are not part of the ledger.
- Procedures that differ only in OUT arguments are treated as one routine.
- Attributes not listed in FM-35 (`COST`, `ROWS`, `SUPPORT`, `TRANSFORM`,
  `WINDOW`) are not recorded.
