import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Builds dist/cli.js once, before any test file runs, so CLI/e2e tests never race on dist/. */
export default async function setup(): Promise<void> {
  await execFileAsync(join(ROOT, 'node_modules', '.bin', 'tsup'), ['src/cli.ts', '--format', 'esm', '--clean'], {
    cwd: ROOT,
  });
}
