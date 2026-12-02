import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChangedTest } from '../audit/assertions.js';
import { showBlob, type GitOptions } from '../git/git.js';
import type { DiffScope } from '../git/scope.js';
import type { ExcludedTest, Finding, RbgTestResult, RedBeforeGreen, TestOutcome } from '../report/types.js';
import { isIncluded, readRedgateConfig } from './config.js';
import { runPlaywright } from './playwright.js';
import type { TestRun } from './results.js';
import { detectRunner, SUPPORTED_RUNNERS } from './runner.js';
import { runVitest } from './vitest.js';
import { provisionDependencies, pruneOrphanWorktrees, withWorktrees } from './worktree.js';

export interface RedBeforeGreenOptions extends GitOptions {
  scope: DiffScope;
  changedTests: readonly ChangedTest[];
  /** Per vitest run; defaults to 5 minutes. */
  vitestTimeoutMs?: number;
}

export interface RedBeforeGreenResult {
  findings: Finding[];
  redBeforeGreen: RedBeforeGreen;
}

function outcomeOf(run: TestRun, file: string, name: readonly string[]): TestOutcome {
  const result = run.get(file);
  if (!result) return 'missing';
  const key = name.join('\0');
  const found = result.tests.find((t) => t.name.join('\0') === key);
  if (found) return found.outcome;
  // The file ran but crashed before collecting tests (e.g. it imports code that doesn't exist yet).
  return result.failed && result.tests.length === 0 ? 'failed' : 'missing';
}

const TEST_ONLY_DIRS = new Set(['test', 'tests', '__tests__', 'fixtures', '__fixtures__']);

/**
 * A testHelper is overlaid only when it lives under a test-only directory. `helpers/` alone is not
 * enough: `src/helpers/*.ts` is usually production code, and overlaying it would make base pass.
 */
export function isOverlayable(path: string): boolean {
  return path.split('/').slice(0, -1).some((dir) => TEST_ONLY_DIRS.has(dir));
}

/** Copies head's version of every changed test file (and test-only helper) into the base worktree. */
async function overlayHeadTests(scope: DiffScope, baseWorktree: string, options: GitOptions): Promise<void> {
  const files = [...scope.byCategory.test, ...scope.byCategory.testHelper.filter((f) => isOverlayable(f.path))];
  for (const file of files) {
    const bytes = await showBlob(scope.cwd, scope.headSha, file.path, options);
    const target = join(baseWorktree, ...file.path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

/**
 * Runs the new or modified tests of head against base production code (must fail)
 * and against head (must pass).
 */
export async function runRedBeforeGreen(options: RedBeforeGreenOptions): Promise<RedBeforeGreenResult> {
  const { scope, changedTests } = options;
  if (changedTests.length === 0) {
    return { findings: [], redBeforeGreen: { status: 'skipped', reason: 'no new or modified tests', tests: [] } };
  }

  const gitOptions: GitOptions = { signal: options.signal };
  const runner = await detectRunner(scope.cwd, scope.headSha, gitOptions);
  if (runner === undefined) {
    const reason = `no supported test runner found in package.json (supported: ${SUPPORTED_RUNNERS.join(', ')})`;
    const n = changedTests.length;
    const what = n === 1 ? '1 new or modified test was' : `${n} new or modified tests were`;
    return {
      findings: [
        {
          rule: 'red-before-green-skipped',
          severity: 'warning',
          file: 'package.json',
          line: 1,
          test: [],
          message: `${what} not executed: ${reason}`,
        },
      ],
      redBeforeGreen: { status: 'skipped', reason, tests: [] },
    };
  }
  const config = await readRedgateConfig(scope.cwd, scope.headSha, gitOptions);
  const runConfig = config.run;
  const selected = changedTests.filter((t) => isIncluded(runConfig, t.file));
  const excluded: ExcludedTest[] = changedTests
    .filter((t) => !isIncluded(runConfig, t.file))
    .map((t) => ({ file: t.file, test: t.test.name }));
  const withExcluded = <T extends RedBeforeGreen>(rbg: T): T => (excluded.length > 0 ? { ...rbg, excluded } : rbg);

  if (selected.length === 0) {
    return {
      findings: [],
      redBeforeGreen: withExcluded({
        status: 'skipped',
        reason: `all ${changedTests.length} new or modified tests are excluded by "redgate.run" in package.json`,
        tests: [],
      }),
    };
  }

  const runTests = runner === 'vitest' ? runVitest : runPlaywright;
  await pruneOrphanWorktrees(scope.cwd);
  const files = [...new Set(selected.map((t) => t.file))].sort();

  const [baseRun, headRun] = await withWorktrees(
    scope.cwd,
    [scope.mergeBaseSha, scope.headSha],
    async ([baseWt, headWt]) => {
      if (!baseWt || !headWt) throw new Error('expected two worktrees');
      await overlayHeadTests(scope, baseWt.path, gitOptions);
      for (const wt of [baseWt, headWt]) {
        await provisionDependencies({
          repoRoot: scope.cwd,
          worktree: wt.path,
          lockfileSame: scope.lockfileSame,
          signal: options.signal,
        });
      }
      const run = { files, signal: options.signal, timeoutMs: options.vitestTimeoutMs };
      const base = await runTests({ ...run, cwd: baseWt.path });
      const head = await runTests({ ...run, cwd: headWt.path });
      return [base, head] as const;
    },
    gitOptions,
  );

  const tests: RbgTestResult[] = [];
  const findings: Finding[] = [];
  for (const { file, test } of selected) {
    const base = outcomeOf(baseRun, file, test.name);
    const head = outcomeOf(headRun, file, test.name);
    tests.push({ file, test: test.name, base, head });
    const at = { file, line: test.line, test: test.name };

    if (head === 'missing' || head === 'skipped') {
      findings.push({
        rule: 'test-not-run',
        severity: 'warning',
        ...at,
        message:
          head === 'missing'
            ? `test was not found in the ${runner} report (dynamic name or excluded by the ${runner} config)`
            : 'test was skipped at runtime on head',
      });
      continue;
    }
    if (head === 'failed') {
      findings.push({ rule: 'test-fails-on-head', severity: 'error', ...at, message: 'test fails on head' });
    }
    if (base === 'passed') {
      findings.push({
        rule: 'test-passes-on-base',
        severity: config.passOnBase,
        ...at,
        message: 'test passes against the base production code, so it does not prove the change',
      });
    }
  }

  return { findings, redBeforeGreen: withExcluded({ status: 'ran', tests }) };
}
