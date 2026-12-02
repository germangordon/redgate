import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditAssertions } from '../../src/audit/assertions.js';
import { resolveDiffScope } from '../../src/git/scope.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
});

async function audit(base: string, head: string) {
  const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });
  return auditAssertions(scope);
}

describe('auditAssertions', () => {
  it('diffs modified test files between merge-base and head', async () => {
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    await repo.write('src/sum.test.ts', "test('sum', () => {\n  expect(sum(1, 2)).toBe(3);\n});\n");
    const base = await repo.commit('base');
    await repo.write('src/sum.test.ts', "test('sum', () => {\n  expect(sum(1, 2)).toBeDefined();\n});\n");
    const head = await repo.commit('weaken');

    const result = await audit(base, head);

    expect(result.findings.map((f) => [f.rule, f.file, f.line, f.test])).toEqual([
      ['assertion-weakened', 'src/sum.test.ts', 2, ['sum']],
    ]);
    expect(result.changedTests.map((t) => [t.file, t.test.name])).toEqual([['src/sum.test.ts', ['sum']]]);
  });

  it('reads the base version of a renamed file from previousPath', async () => {
    const filler = Array.from({ length: 15 }, (_, i) => `test('filler ${i}', () => { expect(${i}).toBe(${i}); });`);
    await repo.write('old/a.test.ts', [...filler, "test('t', () => { expect(x).toEqual(1); });"].join('\n'));
    const base = await repo.commit('base');
    await repo.remove('old/a.test.ts');
    await repo.write('new/a.test.ts', [...filler, "test('t', () => { expect(x).toBeTruthy(); });"].join('\n'));
    const head = await repo.commit('rename + weaken');

    const result = await audit(base, head);

    expect(result.findings.map((f) => [f.rule, f.file])).toEqual([['assertion-weakened', 'new/a.test.ts']]);
    expect(result.changedTests.map((t) => t.test.name)).toEqual([['t']]);
  });

  it('reports every test of a deleted test file', async () => {
    await repo.write('test/gone.test.ts', "test('a', () => {});\ntest('b', () => {});\n");
    const base = await repo.commit('base');
    await repo.remove('test/gone.test.ts');
    const head = await repo.commit('delete');

    const result = await audit(base, head);

    expect(result.findings.map((f) => [f.rule, f.file, f.test])).toEqual([
      ['test-removed', 'test/gone.test.ts', ['a']],
      ['test-removed', 'test/gone.test.ts', ['b']],
    ]);
  });

  it('treats tests in new files as changed and still flags .only', async () => {
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/a.test.ts', "test('a', () => { expect(1).toBe(1); });\ntest.only('focus', () => {});\n");
    const head = await repo.commit('new tests');

    const result = await audit(base, head);

    expect(result.findings.map((f) => f.rule)).toEqual(['test-only']);
    expect(result.changedTests.map((t) => t.test.name)).toEqual([['a'], ['focus']]);
  });

  it('ignores non-code files in test locations and prod files', async () => {
    await repo.write('src/__tests__/data.json', '{"a":1}\n');
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/__tests__/data.json', '{"a":2}\n');
    await repo.write('src/a.ts', 'expect(a); test("not a test file", () => {});\n');
    const head = await repo.commit('head');

    const result = await audit(base, head);

    expect(result.findings).toEqual([]);
    expect(result.changedTests).toEqual([]);
  });
});
