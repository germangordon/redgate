import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditAssertions } from '../../src/audit/assertions.js';
import { RedgateError } from '../../src/errors.js';
import { resolveDiffScope } from '../../src/git/scope.js';
import { runRedBeforeGreen } from '../../src/rbg/redBeforeGreen.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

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

async function rbg(base: string, head: string) {
  const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });
  const audit = await auditAssertions(scope);
  return runRedBeforeGreen({ scope, changedTests: audit.changedTests });
}

async function ourWorktreeDirs(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((name) => name.startsWith(`redgate-wt-${process.pid}-`));
}

async function registeredWorktrees(): Promise<number> {
  return (await repo.git('worktree', 'list', '--porcelain')).split('\n').filter((l) => l.startsWith('worktree ')).length;
}

const SUM_TEST = `import { expect, test } from 'vitest';
import { sum } from '../src/sum.js';
test('adds', () => {
  expect(sum(2, 3)).toBe(5);
});
`;

describe('runRedBeforeGreen', () => {
  it('a test that fails on base and passes on head is accepted', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('fix + test');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen).toEqual({
      status: 'ran',
      tests: [{ file: 'test/sum.test.js', test: ['adds'], base: 'failed', head: 'passed' }],
    });
  });

  it('reports a new test that already passes against base', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('correct already');
    await repo.write('src/other.js', 'export const other = 1;\n');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('useless test');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([
      {
        rule: 'test-passes-on-base',
        severity: 'error',
        file: 'test/sum.test.js',
        line: 3,
        test: ['adds'],
        message: 'test passes against the base production code, so it does not prove the change',
      },
    ]);
    expect(result.redBeforeGreen.tests).toEqual([
      { file: 'test/sum.test.js', test: ['adds'], base: 'passed', head: 'passed' },
    ]);
  });

  it('counts a test whose file cannot import base code as failing on base', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/feature.js', 'export const feature = () => 42;\n');
    await repo.write(
      'src/feature.test.js',
      "import { expect, test } from 'vitest';\nimport { feature } from './feature.js';\ntest('feature', () => { expect(feature()).toBe(42); });\n",
    );
    const head = await repo.commit('feature');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen.tests).toEqual([
      { file: 'src/feature.test.js', test: ['feature'], base: 'failed', head: 'passed' },
    ]);
  });

  it('reports a new test that fails on head', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('test without fix');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.severity, f.test])).toEqual([
      ['test-fails-on-head', 'error', ['adds']],
    ]);
  });

  it('overlays head test helpers onto the base worktree', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('base');
    await repo.write('test/helpers/numbers.js', 'export const pair = () => [2, 3];\n');
    await repo.write(
      'test/sum.test.js',
      "import { expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\nimport { pair } from './helpers/numbers.js';\ntest('adds pair', () => { expect(sum(...pair())).toBe(5); });\n",
    );
    const head = await repo.commit('test with new helper');

    const result = await rbg(base, head);

    // Without the overlay the import of the helper would fail on base and hide the problem.
    expect(result.findings.map((f) => f.rule)).toEqual(['test-passes-on-base']);
  });

  it('only judges new or modified tests, not untouched ones in the same file', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\nexport const mul = (a, b) => a + b;\n');
    await repo.write(
      'test/math.test.js',
      "import { expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\ntest('sum', () => { expect(sum(1, 1)).toBe(2); });\n",
    );
    const base = await repo.commit('base');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
    await repo.write(
      'test/math.test.js',
      "import { expect, test } from 'vitest';\nimport { sum, mul } from '../src/sum.js';\ntest('sum', () => { expect(sum(1, 1)).toBe(2); });\ntest('mul', () => { expect(mul(2, 3)).toBe(6); });\n",
    );
    const head = await repo.commit('fix mul');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen.tests).toEqual([
      { file: 'test/math.test.js', test: ['mul'], base: 'failed', head: 'passed' },
    ]);
  });

  it('matches tests nested in describe blocks', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('base');
    await repo.write(
      'test/sum.test.js',
      "import { describe, expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\ndescribe('sum', () => { describe('ints', () => { test('adds', () => { expect(sum(1, 2)).toBe(3); }); }); });\n",
    );
    const head = await repo.commit('nested');

    const result = await rbg(base, head);

    expect(result.redBeforeGreen.tests).toEqual([
      { file: 'test/sum.test.js', test: ['sum', 'ints', 'adds'], base: 'passed', head: 'passed' },
    ]);
  });

  it('is skipped when there are no new or modified tests', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/a.js', 'export const a = 2;\n');
    const head = await repo.commit('prod only');

    const result = await rbg(base, head);

    expect(result).toEqual({
      findings: [],
      redBeforeGreen: { status: 'skipped', reason: 'no new or modified tests', tests: [] },
    });
  });

  it('leaves no worktree behind after a successful run', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('fix');

    await rbg(base, head);

    expect(await ourWorktreeDirs()).toEqual([]);
    expect(await registeredWorktrees()).toBe(1);
  });

  it('cleans up worktrees and raises an environment error when vitest is unavailable', async () => {
    await repo.remove('node_modules');
    await repo.write('node_modules/.keep', '');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('test');

    const error = await rbg(base, head).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RedgateError);
    expect((error as RedgateError).message).toMatch(/vitest/);
    expect(await ourWorktreeDirs()).toEqual([]);
    expect(await registeredWorktrees()).toBe(1);
  });

  it('cleans up worktrees when aborted', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('test/slow.test.js', "import { test } from 'vitest';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 20000)); });\n");
    const head = await repo.commit('slow');
    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });
    const audit = await auditAssertions(scope);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1500);

    const error = await runRedBeforeGreen({ scope, changedTests: audit.changedTests, signal: controller.signal }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(RedgateError);
    expect((error as RedgateError).message).toMatch(/aborted/);
    expect(await ourWorktreeDirs()).toEqual([]);
    expect(await registeredWorktrees()).toBe(1);
  });
});

describe('runRedBeforeGreen: review follow-ups', () => {
  it('does not overlay production code that lives in a helpers/ directory', async () => {
    await repo.write('src/helpers/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy helper');
    await repo.write('src/helpers/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write(
      'test/sum.test.js',
      "import { expect, test } from 'vitest';\nimport { sum } from '../src/helpers/sum.js';\ntest('adds', () => { expect(sum(2, 3)).toBe(5); });\n",
    );
    const head = await repo.commit('fix + test');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen.tests).toEqual([
      { file: 'test/sum.test.js', test: ['adds'], base: 'failed', head: 'passed' },
    ]);
  });

  it('judges tests inside describe(Identifier.name)', async () => {
    await repo.write('src/calc.js', 'export class Calc { add(a, b) { return a + b; } }\n');
    const base = await repo.commit('base');
    await repo.write(
      'test/calc.test.js',
      "import { describe, expect, test } from 'vitest';\nimport { Calc } from '../src/calc.js';\ndescribe(Calc.name, () => {\n  test('adds', () => { expect(new Calc().add(1, 2)).toBe(3); });\n});\n",
    );
    const head = await repo.commit('useless test');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.test])).toEqual([['test-passes-on-base', ['Calc', 'adds']]]);
  });

  it('reports a test skipped at runtime on head as test-not-run', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write(
      'test/a.test.js',
      "import { test } from 'vitest';\ntest('later', (ctx) => {\n  ctx.skip();\n});\n",
    );
    const head = await repo.commit('runtime skip');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.severity, f.line])).toEqual([['test-not-run', 'warning', 2]]);
    expect(result.redBeforeGreen.tests).toEqual([{ file: 'test/a.test.js', test: ['later'], base: 'skipped', head: 'skipped' }]);
  });

  it('turns a vitest timeout into an environment error and still cleans up', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write(
      'test/slow.test.js',
      "import { test } from 'vitest';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 30000)); }, 60000);\n",
    );
    const head = await repo.commit('slow');
    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });
    const audit = await auditAssertions(scope);

    const error = await runRedBeforeGreen({ scope, changedTests: audit.changedTests, vitestTimeoutMs: 2000 }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(RedgateError);
    expect((error as RedgateError).message).toMatch(/timed out/);
    expect(await ourWorktreeDirs()).toEqual([]);
    expect(await registeredWorktrees()).toBe(1);
  });
});

describe('runRedBeforeGreen: no supported runner', () => {
  it('skips with a reason and a warning instead of failing, without creating worktrees', async () => {
    await repo.write('package.json', '{ "name": "fixture", "private": true, "type": "module" }\n');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('base');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('new test');
    const before = await ourWorktreeDirs();

    const result = await rbg(base, head);

    const reason = 'no supported test runner found in package.json (supported: vitest, playwright)';
    expect(result).toEqual({
      findings: [
        {
          rule: 'red-before-green-skipped',
          severity: 'warning',
          file: 'package.json',
          line: 1,
          test: [],
          message: `1 new or modified test was not executed: ${reason}`,
        },
      ],
      redBeforeGreen: { status: 'skipped', reason, tests: [] },
    });
    expect(await ourWorktreeDirs()).toEqual(before);
    expect(await registeredWorktrees()).toBe(1);
  });
});

describe('runRedBeforeGreen: secrets', () => {
  it('vitest tests do not see API keys', async () => {
    process.env.REDGATE_PROBE_API_KEY = 'must-not-leak';
    try {
      await repo.write('src/a.js', 'export const a = 1;\n');
      const base = await repo.commit('base');
      await repo.write(
        'test/env.test.js',
        "import { expect, test } from 'vitest';\ntest('no key', () => { expect(process.env.REDGATE_PROBE_API_KEY).toBeUndefined(); });\n",
      );
      const head = await repo.commit('env test');
      const result = await rbg(base, head);
      expect(result.redBeforeGreen.tests).toEqual([
        { file: 'test/env.test.js', test: ['no key'], base: 'passed', head: 'passed' },
      ]);
    } finally {
      delete process.env.REDGATE_PROBE_API_KEY;
    }
  });
});

describe('runRedBeforeGreen: Playwright Test and redgate.run', () => {
  const PW_PKG = (run?: string[]) =>
    `${JSON.stringify({ name: 'pw-fixture', private: true, devDependencies: { '@playwright/test': '*' }, ...(run ? { redgate: { run } } : {}) })}\n`;
  const UNIT = "import { test, expect } from '@playwright/test';\nimport { sum } from '../../src/sum';\ntest.describe('sum', () => {\n  test('adds', () => { expect(sum(2, 3)).toBe(5); });\n});\n";
  const DEMO = "import { test, expect } from '@playwright/test';\ntest('calls a paid API', () => { expect(process.env.OPENAI_API_KEY).toBeDefined(); });\n";

  it('runs Playwright tests red on base and green on head', async () => {
    await repo.write('package.json', PW_PKG());
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    await repo.write('tests/unit/sum.spec.ts', UNIT);
    const head = await repo.commit('fix + test');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen).toEqual({
      status: 'ran',
      tests: [{ file: 'tests/unit/sum.spec.ts', test: ['sum', 'adds'], base: 'failed', head: 'passed' }],
    });
  });

  it('reports a Playwright test that already passes on base', async () => {
    await repo.write('package.json', PW_PKG());
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    const base = await repo.commit('correct');
    await repo.write('tests/unit/sum.spec.ts', UNIT);
    const head = await repo.commit('useless test');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.file, f.test])).toEqual([
      ['test-passes-on-base', 'tests/unit/sum.spec.ts', ['sum', 'adds']],
    ]);
  });

  it('only executes tests allowed by redgate.run and lists the excluded ones', async () => {
    await repo.write('package.json', PW_PKG(['tests/unit/']));
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    await repo.write('tests/unit/sum.spec.ts', UNIT);
    await repo.write('tests/demo/paid.spec.ts', DEMO);
    const head = await repo.commit('fix + tests');

    const result = await rbg(base, head);

    expect(result.findings).toEqual([]);
    expect(result.redBeforeGreen).toEqual({
      status: 'ran',
      tests: [{ file: 'tests/unit/sum.spec.ts', test: ['sum', 'adds'], base: 'failed', head: 'passed' }],
      excluded: [{ file: 'tests/demo/paid.spec.ts', test: ['calls a paid API'] }],
    });
  });

  it('skips without a warning when redgate.run excludes every changed test', async () => {
    await repo.write('package.json', PW_PKG(['tests/unit/']));
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('tests/demo/paid.spec.ts', DEMO);
    const head = await repo.commit('demo only');
    const before = await ourWorktreeDirs();

    const result = await rbg(base, head);

    expect(result).toEqual({
      findings: [],
      redBeforeGreen: {
        status: 'skipped',
        reason: 'all 1 new or modified tests are excluded by "redgate.run" in package.json',
        tests: [],
        excluded: [{ file: 'tests/demo/paid.spec.ts', test: ['calls a paid API'] }],
      },
    });
    expect(await ourWorktreeDirs()).toEqual(before);
  });
});

describe('runRedBeforeGreen: messages name the runner', () => {
  it('a Playwright test with a dynamic name is reported as not found in the playwright report', async () => {
    await repo.write(
      'package.json',
      `${JSON.stringify({ name: 'pw-fixture', private: true, devDependencies: { '@playwright/test': '*' } })}\n`,
    );
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write(
      'tests/unit/dyn.spec.ts',
      "import { test, expect } from '@playwright/test';\nfor (const n of [1, 2]) {\n  test(`case ${n}`, () => { expect(n).toBeGreaterThan(0); });\n}\n",
    );
    const head = await repo.commit('dynamic names');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.message])).toEqual([
      [
        'test-not-run',
        'test was not found in the playwright report (dynamic name or excluded by the playwright config)',
      ],
    ]);
  });
});

describe('runRedBeforeGreen: passOnBase config', () => {
  it('reports passes-on-base as a warning when package.json asks for it', async () => {
    await repo.write(
      'package.json',
      `${JSON.stringify({ name: 'fixture', private: true, type: 'module', devDependencies: { vitest: '*' }, redgate: { passOnBase: 'warning' } })}\n`,
    );
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('existing code');
    await repo.write('test/sum.test.js', SUM_TEST);
    const head = await repo.commit('backfill test');

    const result = await rbg(base, head);

    expect(result.findings.map((f) => [f.rule, f.severity])).toEqual([['test-passes-on-base', 'warning']]);
  });
});
