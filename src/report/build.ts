import type { DiffScope } from '../git/scope.js';
import type { Finding, RbgTestResult, RedBeforeGreen, Report, ReportFile } from './types.js';

/** Locale-independent string comparison (code unit order). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNames(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const c = compareStrings(a[i] ?? '', b[i] ?? '');
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

function compareFindings(a: Finding, b: Finding): number {
  return (
    compareStrings(a.file, b.file) ||
    a.line - b.line ||
    compareStrings(a.rule, b.rule) ||
    compareNames(a.test, b.test) ||
    compareStrings(a.message, b.message)
  );
}

function normalizeFinding(f: Finding): Finding {
  const out: Finding = {
    rule: f.rule,
    severity: f.severity,
    file: f.file,
    line: f.line,
    test: [...f.test],
    message: f.message,
  };
  if (f.details) {
    const details: Record<string, string> = {};
    for (const key of Object.keys(f.details).sort(compareStrings)) details[key] = f.details[key] ?? '';
    out.details = details;
  }
  return out;
}

function normalizeTest(t: RbgTestResult): RbgTestResult {
  return { file: t.file, test: [...t.test], base: t.base, head: t.head };
}

function normalizeRbg(rbg: RedBeforeGreen): RedBeforeGreen {
  const byFileAndName = (a: { file: string; test: string[] }, b: { file: string; test: string[] }): number =>
    compareStrings(a.file, b.file) || compareNames(a.test, b.test);
  const tests = rbg.tests.map(normalizeTest).sort(byFileAndName);
  const out: RedBeforeGreen =
    rbg.status === 'ran' ? { status: 'ran', tests } : { status: 'skipped', reason: rbg.reason, tests };
  if (rbg.excluded && rbg.excluded.length > 0) {
    out.excluded = rbg.excluded.map((e) => ({ file: e.file, test: [...e.test] })).sort(byFileAndName);
  }
  return out;
}

/** Assembles the public report with a fixed key order and deterministic array order. */
export function buildReport(scope: DiffScope, findings: readonly Finding[], rbg: RedBeforeGreen): Report {
  const sorted = findings.map(normalizeFinding).sort(compareFindings);
  const errors = sorted.filter((f) => f.severity === 'error').length;
  const warnings = sorted.length - errors;

  const files: ReportFile[] = scope.files.map((f) => {
    const file: ReportFile = { path: f.path, status: f.status, category: f.category };
    if (f.previousPath !== undefined) file.previousPath = f.previousPath;
    return file;
  });
  files.sort((a, b) => compareStrings(a.path, b.path));
  const deleted = scope.deleted
    .map((d) => ({ path: d.path, category: d.category }))
    .sort((a, b) => compareStrings(a.path, b.path));

  return {
    version: 1,
    ok: errors === 0,
    base: { ref: scope.baseRef, sha: scope.baseSha },
    head: { ref: scope.headRef, sha: scope.headSha },
    mergeBase: scope.mergeBaseSha,
    scope: { lockfileSame: scope.lockfileSame, files, deleted },
    findings: sorted,
    redBeforeGreen: normalizeRbg(rbg),
    summary: { errors, warnings },
  };
}
