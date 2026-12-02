import { describe, expect, it } from 'vitest';
import { diffTestFile, matcherTier } from '../../src/ast/diff.js';
import { extractTests } from '../../src/ast/extract.js';
import type { Finding } from '../../src/report/types.js';

function diff(base: string | undefined, head: string | undefined) {
  return diffTestFile({
    file: 'a.test.ts',
    base: base === undefined ? undefined : extractTests(base, 'a.test.ts'),
    head: head === undefined ? undefined : extractTests(head, 'a.test.ts'),
  });
}

function rules(findings: Finding[]): string[] {
  return findings.map((f) => f.rule);
}

describe('matcherTier', () => {
  it.each([
    ['toBe', 1, 3],
    ['toEqual', 1, 3],
    ['toStrictEqual', 1, 3],
    ['toHaveBeenCalledWith', 1, 3],
    ['toThrow', 1, 3],
    ['toThrow', 0, 1],
    ['toThrowError', 0, 1],
    ['toHaveProperty', 2, 3],
    ['toHaveProperty', 1, 2],
    ['toMatchObject', 1, 2],
    ['toContain', 1, 2],
    ['toBeGreaterThan', 1, 2],
    ['someCustomMatcher', 1, 2],
    ['toBeDefined', 0, 1],
    ['toBeTruthy', 0, 1],
    ['toBeFalsy', 0, 1],
    ['toHaveBeenCalled', 0, 1],
  ] as const)('%s with %i args is tier %i', (matcher, argc, tier) => {
    expect(matcherTier(matcher, argc, false)).toBe(tier);
  });

  it('negated assertions are tier 1', () => {
    expect(matcherTier('toBe', 1, true)).toBe(1);
  });
});

describe('diffTestFile', () => {
  it('reports nothing for identical files and marks nothing as changed', () => {
    const src = `test('a', () => { expect(sum(1, 2)).toBe(3); });`;
    const result = diff(src, src);
    expect(result.findings).toEqual([]);
    expect(result.changedTests).toEqual([]);
  });

  it('ignores pure formatting changes', () => {
    const result = diff(
      `test('a', () => { expect(sum(1,2)).toBe(3) });`,
      `test("a", () => {\n  // explain\n  expect(sum(1, 2)).toBe(3);\n});`,
    );
    expect(result.findings).toEqual([]);
    expect(result.changedTests).toEqual([]);
  });

  it('reports toBe -> toBeDefined as weakened with from/to details', () => {
    const result = diff(
      `test('a', () => {\n  expect(sum(1, 2)).toBe(3);\n});`,
      `test('a', () => {\n  expect(sum(1, 2)).toBeDefined();\n});`,
    );
    expect(result.findings).toEqual([
      {
        rule: 'assertion-weakened',
        severity: 'error',
        file: 'a.test.ts',
        line: 2,
        test: ['a'],
        message: 'assertion weakened: expect(sum(1, 2)).toBe(3) -> expect(sum(1, 2)).toBeDefined()',
        details: { from: 'toBe', to: 'toBeDefined' },
      },
    ]);
    expect(result.changedTests.map((t) => t.name)).toEqual([['a']]);
  });

  it('reports toEqual -> toBeTruthy and adding .not as weakened', () => {
    const result = diff(
      `test('a', () => { expect(x).toEqual({ a: 1 }); expect(y).toBe(2); });`,
      `test('a', () => { expect(x).toBeTruthy(); expect(y).not.toBe(3); });`,
    );
    expect(rules(result.findings)).toEqual(['assertion-weakened', 'assertion-weakened']);
    expect(result.findings.map((f) => f.details)).toEqual([
      { from: 'toEqual', to: 'toBeTruthy' },
      { from: 'toBe', to: 'not.toBe' },
    ]);
  });

  it('does not report strengthening or same-tier changes', () => {
    const result = diff(
      `test('a', () => { expect(x).toBeDefined(); expect(y).toBe(1); });`,
      `test('a', () => { expect(x).toEqual(1); expect(y).toStrictEqual(1); });`,
    );
    expect(result.findings).toEqual([]);
    expect(result.changedTests).toHaveLength(1);
  });

  it('pairs by subject when assertions are reordered', () => {
    const result = diff(
      `test('a', () => { expect(a).toBe(1); expect(b).toBeTruthy(); });`,
      `test('a', () => { expect(b).toBeTruthy(); expect(a).toBeDefined(); });`,
    );
    expect(result.findings.map((f) => f.details)).toEqual([{ from: 'toBe', to: 'toBeDefined' }]);
  });

  it('reports removed assertions', () => {
    const result = diff(
      `test('a', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});`,
      `test('a', () => {\n  expect(a).toBe(1);\n});`,
    );
    expect(result.findings).toEqual([
      {
        rule: 'assertion-removed',
        severity: 'error',
        file: 'a.test.ts',
        line: 1,
        test: ['a'],
        message: 'assertion removed: expect(b).toBe(2)',
      },
    ]);
  });

  it('reports a removed test with the base line', () => {
    const result = diff(
      `test('keep', () => { expect(1).toBe(1); });\n\ntest('gone', () => { expect(2).toBe(2); });`,
      `test('keep', () => { expect(1).toBe(1); });`,
    );
    expect(result.findings).toEqual([
      {
        rule: 'test-removed',
        severity: 'error',
        file: 'a.test.ts',
        line: 3,
        test: ['gone'],
        message: 'test removed',
      },
    ]);
  });

  it('removing a test that was already skipped or todo is only a warning', () => {
    const result = diff(`it.skip('s', () => {}); it.todo('t');`, ``);
    expect(result.findings.map((f) => [f.rule, f.severity])).toEqual([
      ['test-removed', 'warning'],
      ['test-removed', 'warning'],
    ]);
  });

  it('reports every test of a deleted file as removed', () => {
    const result = diff(`test('a', () => {}); test('b', () => {});`, undefined);
    expect(rules(result.findings)).toEqual(['test-removed', 'test-removed']);
    expect(result.changedTests).toEqual([]);
  });

  it('reports newly skipped, only and todo tests', () => {
    const result = diff(
      `test('a', () => { expect(1).toBe(1); }); test('b', () => {}); test('c', () => {});`,
      `test.skip('a', () => { expect(1).toBe(1); }); test.only('b', () => {}); test.todo('c');`,
    );
    expect(rules(result.findings)).toEqual(['test-skipped', 'test-only', 'test-todo']);
    expect(result.changedTests).toEqual([]);
  });

  it('reports skip via a describe wrapper and does not re-report pre-existing skips', () => {
    const result = diff(
      `describe('d', () => { it('x', () => {}); }); it.skip('old', () => {});`,
      `describe.skip('d', () => { it('x', () => {}); }); it.skip('old', () => {});`,
    );
    expect(result.findings.map((f) => [f.rule, f.test])).toEqual([['test-skipped', ['d', 'x']]]);
  });

  it('new files: all tests are changed; .only/.skip still reported', () => {
    const result = diff(undefined, `test('a', () => { expect(1).toBe(1); }); it.only('b', () => {}); it.skip('c', () => {});`);
    expect(rules(result.findings)).toEqual(['test-only', 'test-skipped']);
    expect(result.changedTests.map((t) => t.name)).toEqual([['a'], ['b']]);
  });

  it('reports expect(...) without matcher only when newly introduced', () => {
    const result = diff(
      `test('a', () => { expect(old); expect(x).toBe(1); });`,
      `test('a', () => { expect(old); expect(x).toBe(1); expect(y); });`,
    );
    expect(result.findings).toEqual([
      {
        rule: 'expect-without-matcher',
        severity: 'error',
        file: 'a.test.ts',
        line: 1,
        test: ['a'],
        message: 'expect(y) has no matcher, so it asserts nothing',
      },
    ]);
  });

  it('a bare expect replacing a real assertion yields both findings', () => {
    const result = diff(`test('a', () => { expect(x).toBe(1); });`, `test('a', () => { expect(x); });`);
    expect(rules(result.findings)).toEqual(['assertion-removed', 'expect-without-matcher']);
  });

  it('matches duplicate test names in order', () => {
    const result = diff(
      `test('dup', () => { expect(a).toBe(1); }); test('dup', () => { expect(b).toBe(2); });`,
      `test('dup', () => { expect(a).toBe(1); }); test('dup', () => { expect(b).toBeDefined(); });`,
    );
    expect(result.findings.map((f) => f.details)).toEqual([{ from: 'toBe', to: 'toBeDefined' }]);
  });

  it('a test converted to todo reports test-todo but not its removed assertions', () => {
    const result = diff(`test('a', () => { expect(1).toBe(1); });`, `test.todo('a');`);
    expect(rules(result.findings)).toEqual(['test-todo']);
  });
});

describe('diffTestFile: pairing', () => {
  it('pairs by subject before pairing by order', () => {
    // Pairing by order alone would compare a.toBe(1) with b.toBeDefined() and report a weakening.
    const result = diff(
      `test('a', () => { expect(a).toBe(1); expect(b).toBeTruthy(); });`,
      `test('a', () => { expect(b).toBeDefined(); expect(a).toBe(2); });`,
    );
    expect(result.findings).toEqual([]);
  });
});
