#!/usr/bin/env node
// pg-history-replay command line.
//   pg-history-replay replay <dir...> [--order interleave|concat]
//                    [--on-duplicate error|last-wins] [--output <file>]
// Prints the JSON ledger (functions, refusals, warnings, ledgerSha256).
// Exit codes: 0 no refusals, 1 refusals, 2 usage error, missing folder or
// duplicate migration.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayHistory, ReplayError } from './replay.mjs';

const USAGE = 'usage: pg-history-replay replay <dir...> [--order interleave|concat] [--on-duplicate error|last-wins] [--output <file>]';

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'replay') throw new UsageError(command === undefined ? 'missing command' : `unknown command "${command}"`);
  const opts = { dirs: [], order: 'interleave', onDuplicate: 'error', output: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--order' || a === '--on-duplicate' || a === '--output') {
      const v = rest[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      if (a === '--order') opts.order = v;
      else if (a === '--on-duplicate') opts.onDuplicate = v;
      else opts.output = v;
    } else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
    else opts.dirs.push(a);
  }
  if (opts.dirs.length === 0) throw new UsageError('missing <dir>');
  return opts;
}

export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr, cwd: process.cwd() }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(`pg-history-replay: ${e.message}\n${USAGE}\n`);
    return 2;
  }
  let ledger;
  try {
    ledger = await replayHistory(
      opts.dirs.map((d) => resolve(io.cwd, d)),
      { order: opts.order, onDuplicate: opts.onDuplicate, labels: opts.dirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '') || d) },
    );
  } catch (e) {
    if (!(e instanceof ReplayError)) throw e;
    io.stderr.write(`pg-history-replay: ${e.message}\n`);
    return 2;
  }
  const out = `${JSON.stringify(ledger, null, 2)}\n`;
  if (opts.output) await writeFile(resolve(io.cwd, opts.output), out);
  else io.stdout.write(out);
  for (const r of ledger.refusals) io.stderr.write(`${r.file}:${r.line}:${r.column}  refusal  ${r.code}  ${r.message}\n`);
  for (const w of ledger.warnings) io.stderr.write(`${w.file}:${w.line}  warning  ${w.code}  ${w.message}\n`);
  io.stderr.write(`pg-history-replay: ${ledger.files.length} file(s), ${ledger.functions.length} function(s), ${ledger.refusals.length} refusal(s), ledger ${ledger.ledgerSha256}\n`);
  return ledger.refusals.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`pg-history-replay: internal error: ${err.stack ?? err}\n`);
      process.exitCode = 2;
    },
  );
}
