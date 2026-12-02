#!/usr/bin/env node
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { runCheck } from './check.js';
import { RedgateError } from './errors.js';
import { toJson } from './report/json.js';
import { toText } from './report/text.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const EXIT_OK = 0;
const EXIT_VIOLATIONS = 1;
const EXIT_ERROR = 2;

const HELP = `redgate ${version}: audit the integrity of the tests in a PR

Usage:
  redgate check --base <ref> --head <ref> [--json]
  redgate --help
  redgate --version

Options:
  --base <ref>   base of the PR (default: HEAD~1); compared through the merge-base
  --head <ref>   head of the PR (default: HEAD)
  --json         print the stable JSON report (contract version 1)

Exit codes:
  0  no violations (warnings allowed)
  1  at least one violation
  2  usage or environment error
`;

function fail(message: string): number {
  process.stderr.write(`redgate: ${message}\nRun "redgate --help" for usage.\n`);
  return EXIT_ERROR;
}

interface CheckArgs {
  base?: string;
  head?: string;
  json: boolean;
}

function parseCheckArgs(argv: string[]): CheckArgs | { help: true } {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (values.help) return { help: true };
  const [extra] = positionals;
  if (extra !== undefined) throw new RedgateError('usage', `unexpected argument "${extra}"`);
  for (const key of ['base', 'head'] as const) {
    if (values[key] === '') throw new RedgateError('usage', `--${key} requires a non-empty ref`);
  }
  return { base: values.base, head: values.head, json: values.json };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${version}\n`);
    return EXIT_OK;
  }
  if (command === undefined) return fail('missing command');
  if (command !== 'check') return fail(`unknown command "${command}"`);

  let args: CheckArgs;
  try {
    const parsed = parseCheckArgs(rest);
    if ('help' in parsed) {
      process.stdout.write(HELP);
      return EXIT_OK;
    }
    args = parsed;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const report = await runCheck({
      cwd: process.cwd(),
      baseRef: args.base,
      headRef: args.head,
      signal: controller.signal,
    });
    process.stdout.write(args.json ? toJson(report) : toText(report));
    return report.ok ? EXIT_OK : EXIT_VIOLATIONS;
  } catch (error) {
    if (error instanceof RedgateError) return fail(error.message);
    return fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`redgate: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_ERROR;
  },
);
