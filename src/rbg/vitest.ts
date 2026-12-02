import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { RedgateError } from '../errors.js';
import { run, RunError } from '../exec.js';
import type { TestOutcome } from '../report/types.js';
import { childEnv } from './worktree.js';

const VITEST_TIMEOUT_MS = 5 * 60_000;

export interface VitestTestResult {
  name: string[];
  outcome: TestOutcome;
}

export interface VitestFileResult {
  /** True when the file itself failed (e.g. an import error) before reporting tests. */
  failed: boolean;
  tests: VitestTestResult[];
}

/** Results keyed by repo-relative file path (`/` separators). */
export type VitestRun = Map<string, VitestFileResult>;

interface JsonAssertion {
  ancestorTitles?: unknown;
  title?: unknown;
  status?: unknown;
}

interface JsonFile {
  name?: unknown;
  status?: unknown;
  assertionResults?: unknown;
}

function toOutcome(status: unknown): TestOutcome {
  if (status === 'passed') return 'passed';
  if (status === 'failed') return 'failed';
  return 'skipped';
}

function parseReport(raw: string, root: string): VitestRun {
  const parsed = JSON.parse(raw) as { testResults?: unknown };
  const results: VitestRun = new Map();
  if (!Array.isArray(parsed.testResults)) return results;
  for (const file of parsed.testResults as JsonFile[]) {
    if (typeof file.name !== 'string') continue;
    const path = relative(root, file.name).split(sep).join('/');
    const tests: VitestTestResult[] = [];
    if (Array.isArray(file.assertionResults)) {
      for (const a of file.assertionResults as JsonAssertion[]) {
        if (typeof a.title !== 'string') continue;
        const ancestors = Array.isArray(a.ancestorTitles)
          ? a.ancestorTitles.filter((t): t is string => typeof t === 'string')
          : [];
        tests.push({ name: [...ancestors, a.title], outcome: toOutcome(a.status) });
      }
    }
    results.set(path, { failed: file.status === 'failed', tests });
  }
  return results;
}

export interface RunVitestOptions {
  /** Worktree root where vitest runs. */
  cwd: string;
  /** Repo-relative test files to run. */
  files: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Runs vitest with the JSON reporter and returns per-test outcomes. Exit code is ignored. */
export async function runVitest(options: RunVitestOptions): Promise<VitestRun> {
  const root = await realpath(options.cwd);
  const bin = join(root, 'node_modules', '.bin', 'vitest');
  try {
    await access(bin);
  } catch {
    throw new RedgateError('environment', 'vitest not found in node_modules/.bin; redgate only supports vitest');
  }

  const timeoutMs = options.timeoutMs ?? VITEST_TIMEOUT_MS;
  const outDir = await mkdtemp(join(await realpath(tmpdir()), `redgate-report-${process.pid}-`));
  const outFile = join(outDir, 'report.json');
  try {
    let failure: RunError | undefined;
    try {
      await run(bin, ['run', '--reporter=json', `--outputFile=${outFile}`, '--passWithNoTests', ...options.files], {
        cwd: root,
        env: childEnv(),
        timeoutMs,
        signal: options.signal,
      });
    } catch (error) {
      if (!(error instanceof RunError)) throw error;
      if (error.aborted) throw new RedgateError('environment', 'vitest run was aborted', { cause: error });
      if (error.timedOut) {
        throw new RedgateError('environment', `vitest timed out after ${timeoutMs / 1000}s`, { cause: error });
      }
      failure = error;
    }

    let raw: string;
    try {
      raw = await readFile(outFile, 'utf8');
    } catch (error) {
      const detail = failure ? `: ${failure.message}` : '';
      throw new RedgateError('environment', `vitest produced no JSON report${detail}`, { cause: error });
    }
    return parseReport(raw, root);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
