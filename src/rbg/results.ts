import type { TestOutcome } from '../report/types.js';

export interface RunnerTestResult {
  name: string[];
  outcome: TestOutcome;
}

export interface RunnerFileResult {
  /** True when the file itself failed (e.g. an import error) before reporting tests. */
  failed: boolean;
  tests: RunnerTestResult[];
}

/** Results keyed by repo-relative file path (`/` separators). */
export type TestRun = Map<string, RunnerFileResult>;

export interface RunTestsOptions {
  /** Worktree root where the runner executes. */
  cwd: string;
  /** Repo-relative test files to run. */
  files: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}
