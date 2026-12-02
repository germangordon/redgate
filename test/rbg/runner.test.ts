import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectRunner } from '../../src/rbg/runner.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
});

describe('detectRunner', () => {
  it.each([
    ['devDependencies', '{ "devDependencies": { "vitest": "^3.0.0" } }'],
    ['dependencies', '{ "dependencies": { "vitest": "^3.0.0" } }'],
  ])('finds vitest in %s of the commit package.json', async (_where, pkg) => {
    await repo.write('package.json', pkg);
    const sha = await repo.commit('pkg');
    expect(await detectRunner(repo.dir, sha)).toBe('vitest');
  });

  it('reads the given commit, not the working tree', async () => {
    await repo.write('package.json', '{ "devDependencies": { "vitest": "*" } }');
    const withVitest = await repo.commit('with vitest');
    await repo.write('package.json', '{ "devDependencies": {} }');
    const without = await repo.commit('without vitest');
    await repo.write('package.json', '{ "devDependencies": { "vitest": "*" } }');

    expect(await detectRunner(repo.dir, withVitest)).toBe('vitest');
    expect(await detectRunner(repo.dir, without)).toBeUndefined();
  });

  it.each([
    ['no runner dependency', '{ "devDependencies": { "typescript": "*" } }'],
    ['invalid JSON', '{ not json'],
    ['a non-object package.json', '[]'],
  ])('returns undefined for %s', async (_case, pkg) => {
    await repo.write('package.json', pkg);
    const sha = await repo.commit('pkg');
    expect(await detectRunner(repo.dir, sha)).toBeUndefined();
  });

  it('returns undefined without a root package.json', async () => {
    await repo.write('packages/a/package.json', '{ "devDependencies": { "vitest": "*" } }');
    const sha = await repo.commit('nested only');
    expect(await detectRunner(repo.dir, sha)).toBeUndefined();
  });
});

describe('detectRunner: Playwright Test', () => {
  it('detects @playwright/test', async () => {
    await repo.write('package.json', '{ "devDependencies": { "@playwright/test": "^1.49.0" } }');
    const sha = await repo.commit('pw');
    expect(await detectRunner(repo.dir, sha)).toBe('playwright');
  });

  it('prefers vitest when both are declared', async () => {
    await repo.write('package.json', '{ "devDependencies": { "@playwright/test": "*", "vitest": "*" } }');
    const sha = await repo.commit('both');
    expect(await detectRunner(repo.dir, sha)).toBe('vitest');
  });
});
