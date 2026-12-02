import { describe, expect, it } from 'vitest';
import { diffTestFile, matcherTier } from '../../src/ast/diff.js';
import { extractTests, type ExtractedTest } from '../../src/ast/extract.js';

function flags(tests: ExtractedTest[]): Record<string, [boolean, boolean, boolean]> {
  return Object.fromEntries(
    tests.map((t) => [t.name.join(' > '), [t.modifiers.skip, t.modifiers.only, t.modifiers.todo]]),
  );
}

const extract = (source: string) => extractTests(source, 'x.spec.ts');

describe('Playwright Test syntax: discovery', () => {
  it('uses test.describe titles in the name path', () => {
    const tests = extract(`
import { test, expect } from '@playwright/test';
test.describe('login', () => {
  test.describe('with SSO', () => {
    test('redirects', async ({ page }) => { await expect(page).toHaveURL('/home'); });
  });
  test('shows form', async ({ page }) => {});
});
`);
    expect(tests.map((t) => t.name)).toEqual([
      ['login', 'with SSO', 'redirects'],
      ['login', 'shows form'],
    ]);
  });

  it('handles describe modifiers: skip, fixme, only, serial, parallel', () => {
    const tests = extract(`
test.describe.skip('a', () => { test('x', () => {}); });
test.describe.fixme('b', () => { test('x', () => {}); });
test.describe.only('c', () => { test('x', () => {}); });
test.describe.serial('d', () => { test('x', () => {}); });
test.describe.parallel.only('e', () => { test('x', () => {}); });
test.describe.serial.skip('f', () => { test('x', () => {}); });
`);
    expect(flags(tests)).toEqual({
      'a > x': [true, false, false],
      'b > x': [true, false, false],
      'c > x': [false, true, false],
      'd > x': [false, false, false],
      'e > x': [false, true, false],
      'f > x': [true, false, false],
    });
  });

  it('treats test.fixme(title, fn) as skipped and test.fail(title, fn) as a normal test', () => {
    const tests = extract(`
test.fixme('broken', async () => {});
test.fail('known bug', async () => { expect(1).toBe(2); });
`);
    expect(flags(tests)).toEqual({ broken: [true, false, false], 'known bug': [false, false, false] });
    expect(tests[1]?.assertions).toHaveLength(1);
  });

  it('ignores test.describe.configure, test.use, hooks and test.step as tests', () => {
    const tests = extract(`
test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-AR' });
test.beforeEach(async ({ page }) => { await page.goto('/'); });
test.describe('d', () => {
  test.describe.configure({ retries: 2 });
  test('t', async () => {
    await test.step('inner step', async () => { expect(1).toBe(1); });
  });
});
`);
    expect(tests.map((t) => t.name)).toEqual([['d', 't']]);
    expect(tests[0]?.assertions).toHaveLength(1);
  });

  it('an unconditional test.skip() / test.fixme() inside the body skips that test', () => {
    const tests = extract(`
test('a', async () => { test.skip(); expect(1).toBe(1); });
test('b', async () => { test.fixme(); });
test('c', async () => { test.skip(true, 'not ready'); });
test('d', async ({ browserName }) => { test.skip(browserName === 'webkit', 'flaky on webkit'); });
test('e', async () => { test.slow(); });
`);
    expect(flags(tests)).toEqual({
      a: [true, false, false],
      b: [true, false, false],
      c: [true, false, false],
      d: [false, false, false],
      e: [false, false, false],
    });
  });

  it('an unconditional test.skip() in a describe body or at file level skips every test in scope', () => {
    const inDescribe = extract(`
test.describe('d', () => {
  test.skip();
  test('x', () => {});
});
test('outside', () => {});
`);
    expect(flags(inDescribe)).toEqual({ 'd > x': [true, false, false], outside: [false, false, false] });

    const atFile = extract(`
test.fixme();
test('x', () => {});
test.describe('d', () => { test('y', () => {}); });
`);
    expect(flags(atFile)).toEqual({ x: [true, false, false], 'd > y': [true, false, false] });
  });
});

describe('Playwright Test syntax: matcher tiers', () => {
  it.each([
    ['toHaveText', 1, 3],
    ['toHaveValue', 1, 3],
    ['toHaveURL', 1, 3],
    ['toHaveTitle', 1, 3],
    ['toHaveCount', 1, 3],
    ['toHaveScreenshot', 0, 3],
    ['toMatchAriaSnapshot', 1, 3],
    ['toHaveAttribute', 2, 3],
    ['toHaveAttribute', 1, 2],
    ['toContainText', 1, 2],
    ['toBeEnabled', 0, 2],
    ['toBeVisible', 0, 1],
    ['toBeAttached', 0, 1],
  ] as const)('%s with %i args is tier %i', (matcher, argc, tier) => {
    expect(matcherTier(matcher, argc, false)).toBe(tier);
  });
});

describe('Playwright Test syntax: diff', () => {
  const run = (base: string, head: string) =>
    diffTestFile({ file: 'x.spec.ts', base: extract(base), head: extract(head) });

  it('toHaveText -> toBeVisible is a weakening', () => {
    const result = run(
      `test.describe('cart', () => { test('total', async ({ page }) => { await expect(page.getByTestId('total')).toHaveText('$10'); }); });`,
      `test.describe('cart', () => { test('total', async ({ page }) => { await expect(page.getByTestId('total')).toBeVisible(); }); });`,
    );
    expect(result.findings.map((f) => [f.rule, f.test, f.details])).toEqual([
      ['assertion-weakened', ['cart', 'total'], { from: 'toHaveText', to: 'toBeVisible' }],
    ]);
  });

  it('adding test.skip() inside a test body is reported as test-skipped', () => {
    const result = run(
      `test('pay', async () => { expect(pay()).toBe(true); });`,
      `test('pay', async () => { test.skip(); expect(pay()).toBe(true); });`,
    );
    expect(result.findings.map((f) => f.rule)).toEqual(['test-skipped']);
    expect(result.changedTests).toEqual([]);
  });
});
