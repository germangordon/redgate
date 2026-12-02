import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { RedgateError } from '../errors.js';
import { run, RunError } from '../exec.js';
import type { TestOutcome } from '../report/types.js';
import { testEnv } from './env.js';
import type { RunnerTestResult, RunTestsOptions, TestRun } from './results.js';

const PLAYWRIGHT_TIMEOUT_MS = 5 * 60_000;

interface JsonSpec {
  title?: unknown;
  file?: unknown;
  tests?: unknown;
}

interface JsonSuite {
  title?: unknown;
  specs?: unknown;
  suites?: unknown;
}

interface JsonReport {
  config?: { rootDir?: unknown };
  suites?: unknown;
  errors?: unknown;
}

const toPosix = (path: string): string => path.split(sep).join('/');
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** One spec may run in several projects (browsers): failed anywhere ⇒ failed; skipped everywhere ⇒ skipped. */
function aggregate(tests: unknown): TestOutcome {
  const statuses = Array.isArray(tests)
    ? tests.map((t: { status?: unknown }) => t.status).filter((s): s is string => typeof s === 'string')
    : [];
  if (statuses.length === 0) return 'skipped';
  if (statuses.includes('unexpected')) return 'failed';
  if (statuses.every((s) => s === 'skipped')) return 'skipped';
  return 'passed';
}

async function parseReport(raw: string, root: string, file: string, results: TestRun): Promise<void> {
  const report = JSON.parse(raw) as JsonReport;
  const rootDir = typeof report.config?.rootDir === 'string' ? await real(report.config.rootDir) : root;

  // A file that cannot be loaded aborts the whole run and is only reported in `errors`.
  if (Array.isArray(report.errors)) {
    for (const error of report.errors as Array<{ location?: { file?: unknown } }>) {
      const location = error.location?.file;
      if (typeof location !== 'string') continue;
      const path = toPosix(relative(root, await real(isAbsolute(location) ? location : join(rootDir, location))));
      if (path === file) {
        results.set(file, { failed: true, tests: [] });
        return;
      }
    }
  }

  const tests = new Map<string, RunnerTestResult[]>();
  const walk = (suite: JsonSuite, titles: string[]): void => {
    if (Array.isArray(suite.specs)) {
      for (const spec of suite.specs as JsonSpec[]) {
        if (typeof spec.title !== 'string' || typeof spec.file !== 'string') continue;
        const path = toPosix(relative(root, join(rootDir, spec.file)));
        const list = tests.get(path) ?? [];
        list.push({ name: [...titles, spec.title], outcome: aggregate(spec.tests) });
        tests.set(path, list);
      }
    }
    if (Array.isArray(suite.suites)) {
      for (const child of suite.suites as JsonSuite[]) {
        walk(child, typeof child.title === 'string' ? [...titles, child.title] : titles);
      }
    }
  };
  // Top-level suites are files: their title is the file path, not a describe title.
  if (Array.isArray(report.suites)) for (const fileSuite of report.suites as JsonSuite[]) walk(fileSuite, []);

  for (const [path, list] of tests) results.set(path, { failed: false, tests: list });
}

/**
 * Runs Playwright Test with the JSON reporter, one file at a time: a file that fails to load
 * aborts a whole Playwright run, so isolating files keeps the others' results.
 */
export async function runPlaywright(options: RunTestsOptions): Promise<TestRun> {
  const root = await realpath(options.cwd);
  const bin = join(root, 'node_modules', '.bin', 'playwright');
  try {
    await access(bin);
  } catch {
    throw new RedgateError('environment', 'playwright not found in node_modules/.bin (install @playwright/test)');
  }

  const timeoutMs = options.timeoutMs ?? PLAYWRIGHT_TIMEOUT_MS;
  const outDir = await mkdtemp(join(await realpath(tmpdir()), `redgate-report-${process.pid}-`));
  const results: TestRun = new Map();
  try {
    const files = [...options.files].sort();
    for (const [index, file] of files.entries()) {
      const outFile = join(outDir, `${index}.json`);
      let failure: RunError | undefined;
      try {
        await run(bin, ['test', '--reporter=json', escapeRegExp(file)], {
          cwd: root,
          env: { ...testEnv(), PLAYWRIGHT_JSON_OUTPUT_NAME: outFile },
          timeoutMs,
          signal: options.signal,
        });
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        if (error.aborted) throw new RedgateError('environment', 'playwright run was aborted', { cause: error });
        if (error.timedOut) {
          throw new RedgateError('environment', `playwright timed out after ${timeoutMs / 1000}s`, { cause: error });
        }
        failure = error;
      }

      let raw: string;
      try {
        raw = await readFile(outFile, 'utf8');
      } catch (error) {
        const detail = failure ? `: ${failure.message}` : '';
        throw new RedgateError('environment', `playwright produced no JSON report${detail}`, { cause: error });
      }
      await parseReport(raw, root, file, results);
    }
    return results;
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
