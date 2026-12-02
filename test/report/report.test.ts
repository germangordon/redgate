import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCheck } from '../../src/check.js';
import type { DiffScope } from '../../src/git/scope.js';
import { buildReport } from '../../src/report/build.js';
import { toJson } from '../../src/report/json.js';
import { toText } from '../../src/report/text.js';
import type { Finding, RedBeforeGreen } from '../../src/report/types.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

const SHA = (c: string): string => c.repeat(40);

function scope(overrides: Partial<DiffScope> = {}): DiffScope {
  const files: DiffScope['files'] = [
    { path: 'src/a.ts', status: 'M', category: 'prod' },
    { path: 'test/a.test.ts', status: 'R', category: 'test', previousPath: 'test/old.test.ts' },
  ];
  return {
    cwd: '/somewhere/on/disk/repo',
    baseRef: 'main',
    headRef: 'feature',
    baseSha: SHA('a'),
    headSha: SHA('b'),
    mergeBaseSha: SHA('c'),
    files,
    deleted: [{ path: 'test/gone.test.ts', category: 'test' }],
    byCategory: { prod: [files[0]!], test: [files[1]!], testHelper: [], lockfile: [] },
    lockfileSame: true,
    ...overrides,
  };
}

const finding = (f: Partial<Finding>): Finding => ({
  rule: 'assertion-removed',
  severity: 'error',
  file: 'test/a.test.ts',
  line: 1,
  test: ['t'],
  message: 'm',
  ...f,
});

const SKIPPED: RedBeforeGreen = { status: 'skipped', reason: 'no new or modified tests', tests: [] };

describe('buildReport', () => {
  it('has a fixed key order and never includes the absolute cwd', () => {
    const report = buildReport(scope(), [], SKIPPED);
    expect(Object.keys(report)).toEqual([
      'version',
      'ok',
      'base',
      'head',
      'mergeBase',
      'scope',
      'findings',
      'redBeforeGreen',
      'summary',
    ]);
    expect(report.base).toEqual({ ref: 'main', sha: SHA('a') });
    expect(report.head).toEqual({ ref: 'feature', sha: SHA('b') });
    expect(report.mergeBase).toBe(SHA('c'));
    expect(JSON.stringify(report)).not.toContain('/somewhere');
  });

  it('keeps previousPath only for renames and lists deletions', () => {
    const report = buildReport(scope(), [], SKIPPED);
    expect(report.scope).toEqual({
      lockfileSame: true,
      files: [
        { path: 'src/a.ts', status: 'M', category: 'prod' },
        { path: 'test/a.test.ts', status: 'R', category: 'test', previousPath: 'test/old.test.ts' },
      ],
      deleted: [{ path: 'test/gone.test.ts', category: 'test' }],
    });
    expect(Object.keys(report.scope.files[0] ?? {})).toEqual(['path', 'status', 'category']);
  });

  it('sorts findings by file, line, rule, test and message regardless of input order', () => {
    const input = [
      finding({ file: 'b.test.ts', line: 1 }),
      finding({ file: 'a.test.ts', line: 10 }),
      finding({ file: 'a.test.ts', line: 2, rule: 'test-skipped' }),
      finding({ file: 'a.test.ts', line: 2, rule: 'assertion-weakened', test: ['z'] }),
      finding({ file: 'a.test.ts', line: 2, rule: 'assertion-weakened', test: ['y'] }),
    ];
    const order = (fs: Finding[]) => buildReport(scope(), fs, SKIPPED).findings.map((f) => `${f.file}:${f.line}:${f.rule}:${f.test.join('>')}`);
    const expected = [
      'a.test.ts:2:assertion-weakened:y',
      'a.test.ts:2:assertion-weakened:z',
      'a.test.ts:2:test-skipped:t',
      'a.test.ts:10:assertion-removed:t',
      'b.test.ts:1:assertion-removed:t',
    ];
    expect(order(input)).toEqual(expected);
    expect(order([...input].reverse())).toEqual(expected);
  });

  it('sorts red-before-green tests by file then name', () => {
    const rbg: RedBeforeGreen = {
      status: 'ran',
      tests: [
        { file: 'b.test.ts', test: ['x'], base: 'failed', head: 'passed' },
        { file: 'a.test.ts', test: ['z'], base: 'failed', head: 'passed' },
        { file: 'a.test.ts', test: ['d', 'a'], base: 'failed', head: 'passed' },
      ],
    };
    const report = buildReport(scope(), [], rbg);
    expect(report.redBeforeGreen.tests.map((t) => `${t.file}:${t.test.join('>')}`)).toEqual([
      'a.test.ts:d>a',
      'a.test.ts:z',
      'b.test.ts:x',
    ]);
  });

  it('counts errors and warnings; ok only without errors', () => {
    const warningsOnly = buildReport(scope(), [finding({ severity: 'warning' })], SKIPPED);
    expect(warningsOnly.summary).toEqual({ errors: 0, warnings: 1 });
    expect(warningsOnly.ok).toBe(true);

    const mixed = buildReport(scope(), [finding({}), finding({ severity: 'warning', line: 2 })], SKIPPED);
    expect(mixed.summary).toEqual({ errors: 1, warnings: 1 });
    expect(mixed.ok).toBe(false);
  });
});

describe('toJson', () => {
  it('is 2-space indented with a trailing newline', () => {
    const json = toJson(buildReport(scope(), [], SKIPPED));
    expect(json.endsWith('}\n')).toBe(true);
    expect(json.split('\n')[1]).toBe('  "version": 1,');
    expect(JSON.parse(json).version).toBe(1);
  });
});

describe('toText', () => {
  it('renders header, scope, findings, red-before-green and the verdict', () => {
    const report = buildReport(
      scope({ lockfileSame: false }),
      [
        finding({
          rule: 'assertion-weakened',
          line: 12,
          test: ['sum', 'adds'],
          message: 'assertion weakened: expect(x).toBe(1) -> expect(x).toBeDefined()',
        }),
        finding({ rule: 'test-not-run', severity: 'warning', line: 3, message: 'not run' }),
      ],
      { status: 'ran', tests: [{ file: 'test/a.test.ts', test: ['sum', 'adds'], base: 'passed', head: 'passed' }] },
    );
    const text = toText(report);
    expect(text).toContain('base main (aaaaaaa) -> head feature (bbbbbbb), merge-base ccccccc');
    expect(text).toContain('2 changed (prod 1, test 1, testHelper 0, lockfile 0), 1 deleted, lockfiles changed');
    expect(text).toContain('error    assertion-weakened  test/a.test.ts:12  sum > adds');
    expect(text).toContain('assertion weakened: expect(x).toBe(1) -> expect(x).toBeDefined()');
    expect(text).toContain('warning  test-not-run  test/a.test.ts:3  t');
    expect(text).toContain('test/a.test.ts  sum > adds  base: passed  head: passed');
    expect(text.trimEnd().endsWith('FAIL: 1 error, 1 warning')).toBe(true);
  });

  it('says so when there is nothing to report', () => {
    const text = toText(buildReport(scope(), [], SKIPPED));
    expect(text).toContain('findings: none');
    expect(text).toContain('red-before-green: skipped (no new or modified tests)');
    expect(text.trimEnd().endsWith('OK: 0 errors, 0 warnings')).toBe(true);
  });
});

describe('runCheck', () => {
  let repo: TestRepo;

  beforeEach(async () => {
    repo = await createRepo();
    await repo.write('.gitignore', 'node_modules\n');
    await repo.write('package.json', '{ "name": "fixture", "private": true, "type": "module", "devDependencies": { "vitest": "*" } }\n');
    await repo.linkNodeModules();
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('combines scope, AST findings and red-before-green into one deterministic report', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write(
      'test/sum.test.js',
      "import { expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\ntest('adds', () => {\n  expect(sum(2, 3)).toBe(5);\n});\n",
    );
    const base = await repo.commit('base');
    await repo.write(
      'test/sum.test.js',
      "import { expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\ntest('adds', () => {\n  expect(sum(2, 3)).toBeDefined();\n});\n",
    );
    const head = await repo.commit('weaken');

    const first = await runCheck({ cwd: repo.dir, baseRef: base, headRef: head });
    const second = await runCheck({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(toJson(first)).toBe(toJson(second));
    expect(toJson(first)).not.toContain(repo.dir);
    expect(toJson(first)).not.toContain(tmpdir());
    expect(first.ok).toBe(false);
    expect(first.findings.map((f) => [f.rule, f.line])).toEqual([
      ['test-passes-on-base', 3],
      ['assertion-weakened', 4],
    ]);
    expect(first.redBeforeGreen).toEqual({
      status: 'ran',
      tests: [{ file: 'test/sum.test.js', test: ['adds'], base: 'passed', head: 'passed' }],
    });
  });
});

describe('buildReport: locale independence', () => {
  it('sorts by UTF-16 code unit, not by locale (uppercase before lowercase, - before _)', () => {
    const files = ['a.test.ts', '_x.test.ts', 'B.test.ts', '-y.test.ts'];
    const report = buildReport(scope(), files.map((file) => finding({ file })), SKIPPED);
    expect(report.findings.map((f) => f.file)).toEqual(['-y.test.ts', 'B.test.ts', '_x.test.ts', 'a.test.ts']);
  });
});

describe('report: excluded tests', () => {
  const rbg: RedBeforeGreen = {
    status: 'ran',
    tests: [{ file: 'tests/unit/a.spec.ts', test: ['a'], base: 'failed', head: 'passed' }],
    excluded: [
      { file: 'tests/demo/z.spec.ts', test: ['z'] },
      { file: 'tests/demo/b.spec.ts', test: ['b'] },
    ],
  };

  it('keeps excluded tests sorted and only when present', () => {
    const report = buildReport(scope(), [], rbg);
    expect(report.redBeforeGreen.excluded).toEqual([
      { file: 'tests/demo/b.spec.ts', test: ['b'] },
      { file: 'tests/demo/z.spec.ts', test: ['z'] },
    ]);
    expect(Object.keys(buildReport(scope(), [], SKIPPED).redBeforeGreen)).toEqual(['status', 'reason', 'tests']);
  });

  it('mentions excluded tests in the text report', () => {
    const text = toText(buildReport(scope(), [], rbg));
    expect(text).toContain('red-before-green: ran 1 test (2 excluded by "redgate.run" in package.json)');
  });
});
