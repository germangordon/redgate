import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChangedTest } from '../audit/assertions.js';
import { showBlob, type GitOptions } from '../git/git.js';
import type { DiffScope } from '../git/scope.js';
import type { Finding, RbgTestResult, RedBeforeGreen, TestOutcome } from '../report/types.js';
import { runVitest, type VitestRun } from './vitest.js';
import { provisionDependencies, pruneOrphanWorktrees, withWorktrees } from './worktree.js';

export interface RedBeforeGreenOptions extends GitOptions {
  scope: DiffScope;
  changedTests: readonly ChangedTest[];
}

export interface RedBeforeGreenResult {
  findings: Finding[];
  redBeforeGreen: RedBeforeGreen;
}

function outcomeOf(run: VitestRun, file: string, name: readonly string[]): TestOutcome {
  const result = run.get(file);
  if (!result) return 'missing';
  const key = name.join('\0');
  const found = result.tests.find((t) => t.name.join('\0') === key);
  if (found) return found.outcome;
  // The file ran but crashed before collecting tests (e.g. it imports code that doesn't exist yet).
  return result.failed && result.tests.length === 0 ? 'failed' : 'missing';
}

/** Copies head's version of every changed test and test helper file into the base worktree. */
async function overlayHeadTests(scope: DiffScope, baseWorktree: string, options: GitOptions): Promise<void> {
  const files = [...scope.byCategory.test, ...scope.byCategory.testHelper];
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
  await pruneOrphanWorktrees(scope.cwd);
  const files = [...new Set(changedTests.map((t) => t.file))].sort();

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
      const base = await runVitest({ cwd: baseWt.path, files, signal: options.signal });
      const head = await runVitest({ cwd: headWt.path, files, signal: options.signal });
      return [base, head] as const;
    },
    gitOptions,
  );

  const tests: RbgTestResult[] = [];
  const findings: Finding[] = [];
  for (const { file, test } of changedTests) {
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
            ? 'test was not found in the vitest report (dynamic name or excluded by the vitest config)'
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
        severity: 'error',
        ...at,
        message: 'test passes against the base production code, so it does not prove the change',
      });
    }
  }

  return { findings, redBeforeGreen: { status: 'ran', tests } };
}
