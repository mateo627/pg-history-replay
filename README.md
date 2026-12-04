# pg-history-replay

Replays the function history of ordered PostgreSQL migration folders and
prints the resulting function ledger: every function and procedure that
exists at the end, with its signature, attributes, `SET` configuration and a
SHA-256 of its body.

It fixes a common test-loader bug: loading "the newest file that contains
`CREATE FUNCTION f`" instead of replaying every `CREATE`, `CREATE OR
REPLACE`, `ALTER FUNCTION ... SET`, `RENAME`, `SET SCHEMA` and `DROP` in
order. The newest file misses later `ALTER` and `DROP` statements and
in-place rewrites in other folders.

- Zero dependencies. Node.js 22 or newer.
- Written from the PostgreSQL documentation (`CREATE FUNCTION`, `CREATE
  PROCEDURE`, `ALTER FUNCTION`, `ALTER PROCEDURE`, `ALTER ROUTINE`, `DROP
  FUNCTION`, `DROP SCHEMA`, `DO`, and the "Lexical Structure" chapter).
- Fails closed: anything that could change functions but cannot be read
  statically is a refusal, and the CLI exits non-zero.

## Usage

```sh
npx pg-history-replay replay supabase/migrations
npx pg-history-replay replay db/migrations db/test-fixtures --output ledger.json
npx pg-history-replay replay base overlay --order concat --on-duplicate last-wins
```

Exit codes: `0` no refusals, `1` refusals (the ledger is still printed), `2`
usage error, missing folder or duplicate migration.

### Order and folder precedence

Each folder is read recursively (`*.sql`). Paths are compared as
forward-slash relative paths in code-unit order, never in file system or
locale order.

- `--order interleave` (default): all folders are merged by relative path;
  equal paths are broken by folder order (the order of the arguments).
- `--order concat`: each folder runs in full, in the order of the
  arguments.
- The same relative path in two folders is an error by default.
  `--on-duplicate last-wins` keeps the copy in the later folder; the ledger
  lists the skipped file under `skipped`.

### What is replayed

| Statement | Effect on the ledger |
| --- | --- |
| `CREATE [OR REPLACE] FUNCTION / PROCEDURE` | Replaces the whole definition. `SET` clauses and attributes from an earlier version do not carry over. |
| `ALTER FUNCTION / PROCEDURE / ROUTINE` | `SET p = v`, `SET p TO v`, `SET p TO DEFAULT`, `SET p FROM CURRENT`, `RESET p`, `RESET ALL`, `SECURITY DEFINER/INVOKER`, volatility, `STRICT`, `LEAKPROOF`, `PARALLEL`, `OWNER TO`, `RENAME TO`, `SET SCHEMA`; several actions in one statement apply in order. |
| `DROP FUNCTION / PROCEDURE / ROUTINE [IF EXISTS]` | Removes each listed routine; without an argument list only when the name is unique. |
| `DROP SCHEMA ... CASCADE` | Removes the schema's routines. |

Function identity follows the `ALTER FUNCTION` and `DROP FUNCTION` docs:
schema, name and input argument types. OUT arguments, argument names and
defaults are ignored, and type aliases from the "Data Types" table resolve to
one name (`int`, `int4` and `integer` are one type; `varchar(10)` is
`character varying`). Unqualified names resolve to `public`.

### Refusals

| Code | When |
| --- | --- |
| `HIDDEN_FUNCTION_DDL` | A `DO` body contains `CREATE`, `ALTER` or `DROP` of a function, procedure or routine (any letter case, comments between words, inside `IF`, nested blocks, `DECLARE`, exception handlers). |
| `DYNAMIC_EXECUTE` | A `DO` body runs `EXECUTE` (outside a `GRANT` or `REVOKE` privilege list). |
| `OPAQUE_DO_BLOCK` | Any other `DO` body that is not exactly `BEGIN`, literal `GRANT`/`REVOKE` statements, `END`; or a `DO` in another language. |
| `UNREADABLE_SIGNATURE` | An argument type that cannot be normalised, such as `t.col%TYPE`. |
| `UNTERMINATED_STATEMENT` | A file ends inside an open parenthesis or `BEGIN ATOMIC` body. |
| `LEX_ERROR` | A file ends inside a string, quoted identifier, dollar quote or comment. |

A `DO` block whose only statements are literal `GRANT` and `REVOKE`
(including `GRANT EXECUTE ON FUNCTION`) is accepted without a refusal.

Each refusal names the file, the line and column of the hidden statement,
the line of the `DO` statement, an excerpt, and `functionHints`: function
names found after hidden DDL keywords, in `'schema.fn(args)'::regprocedure`
or `'schema.fn'::regproc` literals, and in DDL inside string constants of
the block. Refused statements never change the ledger.

Warnings (`DUPLICATE_CREATE`, `AMBIGUOUS_REFERENCE`, `UNKNOWN_FUNCTION`,
`SCHEMA_NOT_EMPTY`, `EXTENSION_NOT_TRACKED`) mark statements PostgreSQL would
reject or that this tool cannot see into; they do not change the exit code.

### Ledger

```json
{
  "format": "pg-history-replay/ledger@1",
  "order": "interleave",
  "files": [{ "dir": "db/migrations", "path": "001_init.sql", "sha256": "..." }],
  "functions": [
    {
      "signature": "app.current_owner(bigint)",
      "kind": "function",
      "returns": "uuid",
      "language": "sql",
      "security": "definer",
      "volatility": "stable",
      "config": { "search_path": ["pg_catalog", "pg_temp"] },
      "bodySha256": "...",
      "history": [{ "op": "create", "file": "db/migrations/001_init.sql", "line": 2 }]
    }
  ],
  "refusals": [],
  "warnings": [],
  "ledgerSha256": "..."
}
```

Keys are sorted and functions are sorted by signature. `ledgerSha256`
covers the function state only (not `history`, file names or folder names),
so it changes exactly when a function would differ in the database.

## Library

```js
import { replayHistory, replayFiles, planMigrations } from 'pg-history-replay';

const ledger = await replayHistory(['db/migrations', 'db/test-fixtures']);
if (ledger.refusals.length) throw new Error('function history cannot be replayed statically');
```

## Tests

```sh
npm test              # behaviour and end-to-end CLI tests
npm run mutation-test # reintroduces each failure mode; every mutant must be caught
```

`npm test` writes `artifacts/e2e-ledger.json` (byte-compared to
`tests/golden/e2e-ledger.json`) and `artifacts/e2e-ledger.sha256`. `npm run
mutation-test` writes `artifacts/mutation-report.json`. See
[FAILURE_MODES.md](FAILURE_MODES.md) for what each test guards and the known
blind spots (`CREATE EXTENSION`, functions created by calling other code).

## License

MIT
