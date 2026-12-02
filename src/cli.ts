#!/usr/bin/env node
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const HELP = `redgate ${version} — audit the integrity of the tests in a PR

Usage:
  redgate check --base <ref> --head <ref> [--json]
  redgate --help
  redgate --version
`;

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${version}\n`);
} else {
  process.stdout.write(HELP);
}
