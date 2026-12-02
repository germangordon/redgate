import type { ChangeStatus, FileCategory } from '../git/scope.js';

export const RULES = [
  'assertion-removed',
  'assertion-weakened',
  'expect-without-matcher',
  'test-removed',
  'test-skipped',
  'test-only',
  'test-todo',
  'test-passes-on-base',
  'test-fails-on-head',
  'test-not-run',
  'red-before-green-skipped',
] as const;

export type Rule = (typeof RULES)[number];

export type Severity = 'error' | 'warning';

export interface Finding {
  rule: Rule;
  severity: Severity;
  /** Repo-relative path. */
  file: string;
  /** 1-based line (head line, or base line for removals). */
  line: number;
  /** describe titles ... test title; empty for file-level findings. */
  test: string[];
  message: string;
  details?: Record<string, string>;
}

export type TestOutcome = 'passed' | 'failed' | 'skipped' | 'missing';

export interface RbgTestResult {
  file: string;
  test: string[];
  base: TestOutcome;
  head: TestOutcome;
}

/** A new or modified test that `redgate.run` in package.json did not allow to execute. */
export interface ExcludedTest {
  file: string;
  test: string[];
}

/** `excluded` is only present when non-empty. */
export type RedBeforeGreen =
  | { status: 'ran'; tests: RbgTestResult[]; excluded?: ExcludedTest[] }
  | { status: 'skipped'; reason: string; tests: RbgTestResult[]; excluded?: ExcludedTest[] };

export interface ReportFile {
  path: string;
  status: ChangeStatus;
  category: FileCategory;
  previousPath?: string;
}

export interface Report {
  version: 1;
  ok: boolean;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  mergeBase: string;
  scope: {
    lockfileSame: boolean;
    files: ReportFile[];
    deleted: Array<{ path: string; category: FileCategory }>;
  };
  findings: Finding[];
  redBeforeGreen: RedBeforeGreen;
  summary: { errors: number; warnings: number };
}
