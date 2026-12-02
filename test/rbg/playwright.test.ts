import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPlaywright } from '../../src/rbg/playwright.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
  await repo.linkNodeModules();
  await repo.write('package.json', '{ "name": "pw-fixture", "private": true }\n');
});

afterEach(async () => {
  await repo.cleanup();
});

const OUTCOMES = `import { test, expect } from '@playwright/test';
test.describe('grp', () => {
  test('pass', () => { expect(1).toBe(1); });
  test('fail', () => { expect(1).toBe(2); });
  test('runtime skip', () => { test.skip(); });
});
`;

describe('runPlaywright', () => {
  it('reports passed, failed and skipped tests with describe titles', async () => {
    await repo.write('tests/unit/a.spec.ts', OUTCOMES);

    const run = await runPlaywright({ cwd: repo.dir, files: ['tests/unit/a.spec.ts'] });

    expect(run.get('tests/unit/a.spec.ts')).toEqual({
      failed: false,
      tests: [
        { name: ['grp', 'pass'], outcome: 'passed' },
        { name: ['grp', 'fail'], outcome: 'failed' },
        { name: ['grp', 'runtime skip'], outcome: 'skipped' },
      ],
    });
  });

  it('isolates a file that fails to load from the other files', async () => {
    await repo.write('tests/unit/a.spec.ts', OUTCOMES);
    await repo.write(
      'tests/unit/b.spec.ts',
      "import { test, expect } from '@playwright/test';\nimport { missing } from './does-not-exist';\ntest('x', () => { expect(missing).toBe(1); });\n",
    );

    const run = await runPlaywright({ cwd: repo.dir, files: ['tests/unit/a.spec.ts', 'tests/unit/b.spec.ts'] });

    expect(run.get('tests/unit/b.spec.ts')).toEqual({ failed: true, tests: [] });
    expect(run.get('tests/unit/a.spec.ts')?.tests).toHaveLength(3);
  });

  it('resolves paths through a config testDir and aggregates projects', async () => {
    await repo.write(
      'playwright.config.ts',
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests', projects: [{ name: 'one' }, { name: 'two' }] });\n",
    );
    await repo.write(
      'tests/unit/p.spec.ts',
      "import { test, expect } from '@playwright/test';\ntest('only fails in two', ({}, info) => { expect(info.project.name).toBe('one'); });\ntest('passes everywhere', () => {});\n",
    );

    const run = await runPlaywright({ cwd: repo.dir, files: ['tests/unit/p.spec.ts'] });

    expect(run.get('tests/unit/p.spec.ts')?.tests).toEqual([
      { name: ['only fails in two'], outcome: 'failed' },
      { name: ['passes everywhere'], outcome: 'passed' },
    ]);
  });

  it('leaves a file outside the config testDir out of the results', async () => {
    await repo.write(
      'playwright.config.ts',
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './e2e' });\n",
    );
    await repo.write('tests/unit/a.spec.ts', OUTCOMES);

    const run = await runPlaywright({ cwd: repo.dir, files: ['tests/unit/a.spec.ts'] });

    expect(run.has('tests/unit/a.spec.ts')).toBe(false);
  });

  it('runs tests without API keys in their environment', async () => {
    process.env.REDGATE_PROBE_API_KEY = 'must-not-leak';
    try {
      await repo.write(
        'tests/unit/env.spec.ts',
        "import { test, expect } from '@playwright/test';\ntest('no key', () => { expect(process.env.REDGATE_PROBE_API_KEY).toBeUndefined(); });\n",
      );
      const run = await runPlaywright({ cwd: repo.dir, files: ['tests/unit/env.spec.ts'] });
      expect(run.get('tests/unit/env.spec.ts')?.tests).toEqual([{ name: ['no key'], outcome: 'passed' }]);
    } finally {
      delete process.env.REDGATE_PROBE_API_KEY;
    }
  });

  it('raises an environment error when playwright is not installed', async () => {
    await repo.remove('node_modules');
    await repo.write('tests/unit/a.spec.ts', OUTCOMES);
    await expect(runPlaywright({ cwd: repo.dir, files: ['tests/unit/a.spec.ts'] })).rejects.toThrow(/playwright/);
  });
});
