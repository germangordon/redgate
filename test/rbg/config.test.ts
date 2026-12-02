import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RedgateError } from '../../src/errors.js';
import { isIncluded, readRedgateConfig, readRunConfig } from '../../src/rbg/config.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
});

async function configOf(pkg: string): Promise<string[] | undefined> {
  await repo.write('package.json', pkg);
  const sha = await repo.commit('pkg');
  return readRunConfig(repo.dir, sha);
}

describe('readRunConfig', () => {
  it('returns undefined when there is no "redgate" field or no package.json', async () => {
    expect(await configOf('{ "name": "x" }')).toBeUndefined();
    await repo.remove('package.json');
    const sha = await repo.commit('no pkg');
    expect(await readRunConfig(repo.dir, sha)).toBeUndefined();
  });

  it('reads redgate.run from the given commit', async () => {
    expect(await configOf('{ "redgate": { "run": ["tests/unit/", "./tests/e2e/login.spec.ts"] } }')).toEqual([
      'tests/unit/',
      'tests/e2e/login.spec.ts',
    ]);
  });

  it.each([
    ['run is not an array', '{ "redgate": { "run": "tests/unit/" } }'],
    ['run has a non-string entry', '{ "redgate": { "run": ["tests/", 3] } }'],
    ['run has an empty entry', '{ "redgate": { "run": [""] } }'],
    ['redgate is not an object', '{ "redgate": true }'],
    ['redgate has an unknown key', '{ "redgate": { "runn": ["tests/"] } }'],
    ['run escapes the repository', '{ "redgate": { "run": ["../other/"] } }'],
  ])('rejects an invalid config (%s) as an environment error', async (_case, pkg) => {
    await expect(configOf(pkg)).rejects.toThrow(RedgateError);
    await expect(configOf(pkg)).rejects.toThrow(/redgate/);
  });
});

describe('isIncluded', () => {
  it.each([
    [undefined, 'tests/demo/a.spec.ts', true],
    [['tests/unit/'], 'tests/unit/a.spec.ts', true],
    [['tests/unit/'], 'tests/unit/deep/a.spec.ts', true],
    [['tests/unit/'], 'tests/demo/a.spec.ts', false],
    [['tests/unit'], 'tests/unit/a.spec.ts', true],
    [['tests/unit'], 'tests/unit-old/a.spec.ts', false],
    [['tests/e2e/login.spec.ts'], 'tests/e2e/login.spec.ts', true],
    [['tests/e2e/login.spec.ts'], 'tests/e2e/login.spec.ts.bak', false],
    [[], 'tests/unit/a.spec.ts', false],
  ] as const)('run=%j, %s -> %s', (run, path, expected) => {
    expect(isIncluded(run === undefined ? undefined : [...run], path)).toBe(expected);
  });
});

describe('readRedgateConfig', () => {
  async function full(pkg: string) {
    await repo.write('package.json', pkg);
    const sha = await repo.commit('pkg');
    return readRedgateConfig(repo.dir, sha);
  }

  it('defaults to no run restriction and passOnBase "error"', async () => {
    expect(await full('{ "name": "x" }')).toEqual({ run: undefined, passOnBase: 'error' });
  });

  it('reads passOnBase "warning" with or without run', async () => {
    expect(await full('{ "redgate": { "passOnBase": "warning" } }')).toEqual({ run: undefined, passOnBase: 'warning' });
    expect(await full('{ "redgate": { "run": ["tests/unit/"], "passOnBase": "error" } }')).toEqual({
      run: ['tests/unit/'],
      passOnBase: 'error',
    });
  });

  it('rejects an unknown passOnBase value', async () => {
    await expect(full('{ "redgate": { "passOnBase": "off" } }')).rejects.toThrow(/passOnBase/);
  });
});
