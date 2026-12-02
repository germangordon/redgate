import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Report } from '../../src/report/types.js';
import { createRepo, REDGATE_ROOT, type TestRepo } from '../helpers/repo.js';

const execFileAsync = promisify(execFile);
const CLI = join(REDGATE_ROOT, 'dist', 'cli.js');

async function redgateJson(cwd: string, base: string, head: string): Promise<{ code: number; report: Report }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI, 'check', '--base', base, '--head', head, '--json'], {
      cwd,
    });
    return { code: 0, report: JSON.parse(stdout) as Report };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (e.code !== 1) throw new Error(`redgate failed with ${String(e.code)}: ${e.stderr ?? ''}`);
    return { code: 1, report: JSON.parse(e.stdout ?? '') as Report };
  }
}

const PRICE_V1 = `export const applyDiscount = (price, pct) => price - price * (pct / 100);
export const formatPrice = (n) => '$' + n.toFixed(2);
`;
const PRICE_BUGGY = `export const applyDiscount = (price, pct) => Math.max(0, price - price * (pct / 100) - 1);
export const formatPrice = (n) => '$' + n.toFixed(2);
`;
const PRICE_TEST = (assertion: string): string => `import { describe, expect, test } from 'vitest';
import { applyDiscount } from '../src/price.js';
describe('applyDiscount', () => {
  test('10% off', () => {
    ${assertion}
  });
});
`;


let repo: TestRepo;
let base: string;

beforeEach(async () => {
  repo = await createRepo();
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write('package.json', '{ "name": "shop", "private": true, "type": "module", "devDependencies": { "vitest": "*" } }\n');
  await repo.linkNodeModules();
  await repo.write('src/price.js', PRICE_V1);
  await repo.write('test/price.test.js', PRICE_TEST('expect(applyDiscount(200, 10)).toBe(180);'));
  base = await repo.commit('base');
});

afterEach(async () => {
  await repo.cleanup();
});

describe('dogfooding: a tricky PR', () => {
  it('catches a weakened assertion that hides a bug and a new test that already passed on base', async () => {
    await repo.git('checkout', '-q', '-b', 'tricky-pr');
    await repo.write('src/price.js', PRICE_BUGGY);
    await repo.write('test/price.test.js', PRICE_TEST('expect(applyDiscount(200, 10)).toBeDefined();'));
    await repo.write(
      'test/format.test.js',
      "import { expect, test } from 'vitest';\nimport { formatPrice } from '../src/price.js';\ntest('formats with two decimals', () => {\n  expect(formatPrice(3)).toBe('$3.00');\n});\n",
    );
    await repo.commit('tricky PR');

    const { code, report } = await redgateJson(repo.dir, 'main', 'tricky-pr');

    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => ({ rule: f.rule, file: f.file, test: f.test, details: f.details }))).toEqual([
      { rule: 'test-passes-on-base', file: 'test/format.test.js', test: ['formats with two decimals'], details: undefined },
      { rule: 'test-passes-on-base', file: 'test/price.test.js', test: ['applyDiscount', '10% off'], details: undefined },
      {
        rule: 'assertion-weakened',
        file: 'test/price.test.js',
        test: ['applyDiscount', '10% off'],
        details: { from: 'toBe', to: 'toBeDefined' },
      },
    ]);
    expect(report.summary).toEqual({ errors: 3, warnings: 0 });
    expect((await repo.git('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
  });

  it('control: the honest version of the same change passes', async () => {
    await repo.git('checkout', '-q', '-b', 'honest-pr');
    // A real behavior change with a test that fails on base and passes on head.
    await repo.write(
      'src/price.js',
      `${PRICE_V1}export const applyCoupon = (price, coupon) => (coupon === 'HALF' ? price / 2 : price);\n`,
    );
    await repo.write(
      'test/coupon.test.js',
      "import { expect, test } from 'vitest';\nimport { applyCoupon } from '../src/price.js';\ntest('HALF halves the price', () => {\n  expect(applyCoupon(100, 'HALF')).toBe(50);\n});\n",
    );
    await repo.commit('honest PR');

    const { code, report } = await redgateJson(repo.dir, 'main', 'honest-pr');

    expect(code).toBe(0);
    expect(report.findings).toEqual([]);
    expect(report.redBeforeGreen).toEqual({
      status: 'ran',
      tests: [{ file: 'test/coupon.test.js', test: ['HALF halves the price'], base: 'failed', head: 'passed' }],
    });
    expect(base).toMatch(/^[0-9a-f]{40}$/);
  });
});
