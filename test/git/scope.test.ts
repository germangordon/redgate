import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyPath, resolveDiffScope, type FileCategory } from '../../src/git/scope.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
});

describe('classifyPath', () => {
  const table: Array<[string, FileCategory]> = [
    ['package-lock.json', 'lockfile'],
    ['pnpm-lock.yaml', 'lockfile'],
    ['yarn.lock', 'lockfile'],
    ['packages/api/package-lock.json', 'lockfile'],
    ['apps/web/yarn.lock', 'lockfile'],
    ['test/fixtures/package-lock.json', 'lockfile'],
    ['src/sum.test.ts', 'test'],
    ['src/sum.spec.js', 'test'],
    ['src/Button.test.tsx', 'test'],
    ['src/__tests__/sum.ts', 'test'],
    ['src/__tests__/data.json', 'test'],
    ['test/helpers/repo.test.ts', 'test'],
    ['test/helpers/repo.ts', 'testHelper'],
    ['tests/setup.js', 'testHelper'],
    ['src/fixtures/user.json', 'testHelper'],
    ['src/__fixtures__/user.tsx', 'testHelper'],
    ['lib/helpers/format.jsx', 'testHelper'],
    ['test/README.md', 'prod'],
    ['test/data.csv', 'prod'],
    ['src/sum.ts', 'prod'],
    ['src/testing.ts', 'prod'],
    ['src/contest/index.ts', 'prod'],
    ['README.md', 'prod'],
    ['package.json', 'prod'],
    ['latest.ts', 'prod'],
  ];

  it.each(table)('%s -> %s', (path, category) => {
    expect(classifyPath(path)).toBe(category);
  });
});

describe('resolveDiffScope', () => {
  it('classifies the four categories in a real commit and keeps deletions apart', async () => {
    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    await repo.write('src/obsolete.ts', 'export const old = 1;\n');
    await repo.write('package-lock.json', '{"lockfileVersion":3}\n');
    const base = await repo.commit('base');

    await repo.write('src/sum.ts', 'export const sum = (a: number, b: number): number => a + b;\n');
    await repo.write('src/sum.test.ts', 'test("sum", () => {});\n');
    await repo.write('src/__tests__/util.ts', 'export {};\n');
    await repo.write('test/helpers/build.ts', 'export const build = () => 1;\n');
    await repo.write('test/NOTES.md', '# notes\n');
    await repo.write('packages/api/pnpm-lock.yaml', 'lockfileVersion: 9\n');
    await repo.remove('src/obsolete.ts');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.baseSha).toBe(base);
    expect(scope.headSha).toBe(head);
    expect(scope.mergeBaseSha).toBe(base);
    expect(scope.baseRef).toBe(base);
    expect(scope.headRef).toBe(head);

    expect(scope.files).toEqual([
      { path: 'packages/api/pnpm-lock.yaml', status: 'A', category: 'lockfile' },
      { path: 'src/__tests__/util.ts', status: 'A', category: 'test' },
      { path: 'src/sum.test.ts', status: 'A', category: 'test' },
      { path: 'src/sum.ts', status: 'M', category: 'prod' },
      { path: 'test/NOTES.md', status: 'A', category: 'prod' },
      { path: 'test/helpers/build.ts', status: 'A', category: 'testHelper' },
    ]);
    expect(scope.deleted).toEqual([{ path: 'src/obsolete.ts', category: 'prod' }]);

    expect(scope.byCategory.prod.map((f) => f.path)).toEqual(['src/sum.ts', 'test/NOTES.md']);
    expect(scope.byCategory.test.map((f) => f.path)).toEqual([
      'src/__tests__/util.ts',
      'src/sum.test.ts',
    ]);
    expect(scope.byCategory.testHelper.map((f) => f.path)).toEqual(['test/helpers/build.ts']);
    expect(scope.byCategory.lockfile.map((f) => f.path)).toEqual(['packages/api/pnpm-lock.yaml']);
    const everyCategorized = Object.values(scope.byCategory).flat();
    expect(everyCategorized.some((f) => f.path === 'src/obsolete.ts')).toBe(false);
  });

  it('defaults to HEAD~1..HEAD', async () => {
    await repo.write('a.ts', 'export const a = 1;\n');
    const base = await repo.commit('one');
    await repo.write('a.ts', 'export const a = 2;\n');
    const head = await repo.commit('two');

    const scope = await resolveDiffScope({ cwd: repo.dir });

    expect(scope.baseRef).toBe('HEAD~1');
    expect(scope.headRef).toBe('HEAD');
    expect(scope.baseSha).toBe(base);
    expect(scope.headSha).toBe(head);
    expect(scope.files).toEqual([{ path: 'a.ts', status: 'M', category: 'prod' }]);
  });

  it('uses the merge-base when base has diverged', async () => {
    await repo.write('a.ts', 'export const a = 1;\n');
    const root = await repo.commit('root');
    await repo.git('checkout', '-q', '-b', 'feature');
    await repo.write('b.ts', 'export const b = 1;\n');
    const head = await repo.commit('feature work');
    await repo.git('checkout', '-q', 'main');
    await repo.write('c.ts', 'export const c = 1;\n');
    const base = await repo.commit('main moved on');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: 'main', headRef: 'feature' });

    expect(scope.baseSha).toBe(base);
    expect(scope.headSha).toBe(head);
    expect(scope.mergeBaseSha).toBe(root);
    expect(scope.files.map((f) => f.path)).toEqual(['b.ts']);
  });

  it('lockfileSame is true when lockfiles are unchanged', async () => {
    await repo.write('package-lock.json', '{"lockfileVersion":3,"packages":{}}\n');
    await repo.write('apps/web/yarn.lock', '# yarn lockfile v1\n');
    const base = await repo.commit('base');
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(true);
  });

  it('lockfileSame is false when a lockfile is modified', async () => {
    await repo.write('package-lock.json', '{"lockfileVersion":3,"packages":{}}\n');
    const base = await repo.commit('base');
    await repo.write('package-lock.json', '{"lockfileVersion":3,"packages":{"x":{}}}\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(false);
  });

  it('lockfileSame is false when a nested lockfile is modified', async () => {
    await repo.write('packages/api/pnpm-lock.yaml', 'lockfileVersion: 9\n');
    const base = await repo.commit('base');
    await repo.write('packages/api/pnpm-lock.yaml', 'lockfileVersion: 9\nimporters: {}\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(false);
  });

  it('lockfileSame is true when there are no lockfiles at all', async () => {
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/a.ts', 'export const a = 2;\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(true);
  });

  it('lockfileSame is false when a lockfile only exists in head', async () => {
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('yarn.lock', '# yarn lockfile v1\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(false);
  });

  it('lockfileSame is false when a lockfile only exists in base', async () => {
    await repo.write('yarn.lock', '# yarn lockfile v1\n');
    const base = await repo.commit('base');
    await repo.remove('yarn.lock');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.lockfileSame).toBe(false);
    expect(scope.deleted).toEqual([{ path: 'yarn.lock', category: 'lockfile' }]);
  });

  it('records renames with previousPath', async () => {
    const body = Array.from({ length: 20 }, (_, i) => `test("case ${i}", () => {});`).join('\n');
    await repo.write('src/old.test.ts', `${body}\n`);
    const base = await repo.commit('base');
    await repo.move('src/old.test.ts', 'test/new.test.ts');
    const head = await repo.commit('rename');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.files).toEqual([
      { path: 'test/new.test.ts', status: 'R', category: 'test', previousPath: 'src/old.test.ts' },
    ]);
    expect(scope.deleted).toEqual([]);
  });

  it('handles paths with spaces and unicode', async () => {
    await repo.write('src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('src/con espacio ñ.test.ts', 'test("x", () => {});\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: repo.dir, baseRef: base, headRef: head });

    expect(scope.files).toEqual([
      { path: 'src/con espacio ñ.test.ts', status: 'A', category: 'test' },
    ]);
  });

  it('works when called from a subdirectory', async () => {
    await repo.write('pkg/src/a.ts', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write('pkg/src/a.ts', 'export const a = 2;\n');
    const head = await repo.commit('head');

    const scope = await resolveDiffScope({ cwd: `${repo.dir}/pkg/src`, baseRef: base, headRef: head });

    expect(scope.cwd).toBe(repo.dir);
    expect(scope.files).toEqual([{ path: 'pkg/src/a.ts', status: 'M', category: 'prod' }]);
  });

  it('fails with a descriptive error for a nonexistent ref', async () => {
    await repo.write('a.ts', 'export const a = 1;\n');
    await repo.commit('one');

    await expect(
      resolveDiffScope({ cwd: repo.dir, baseRef: 'no-such-branch', headRef: 'HEAD' }),
    ).rejects.toThrow(/no-such-branch/);
  });

  it('fails with a descriptive error when HEAD~1 does not exist', async () => {
    await repo.write('a.ts', 'export const a = 1;\n');
    await repo.commit('only commit');

    await expect(resolveDiffScope({ cwd: repo.dir })).rejects.toThrow(
      /cannot resolve base ref "HEAD~1"/,
    );
  });

  it('does not treat a ref starting with a dash as an option', async () => {
    await repo.write('a.ts', 'export const a = 1;\n');
    await repo.commit('one');

    await expect(
      resolveDiffScope({ cwd: repo.dir, baseRef: '--output=pwned', headRef: 'HEAD' }),
    ).rejects.toThrow(/cannot resolve base ref "--output=pwned"/);
  });
});
