import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readdir, readFile, readlink, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RedgateError } from '../../src/errors.js';
import {
  createWorktree,
  detectPackageManager,
  provisionDependencies,
  pruneOrphanWorktrees,
  withWorktrees,
} from '../../src/rbg/worktree.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;
const extraDirs: string[] = [];

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
  for (const dir of extraDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function registeredWorktrees(): Promise<string[]> {
  const out = await repo.git('worktree', 'list', '--porcelain');
  return out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

/** Returns the pid of a process that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  if (pid === undefined) throw new Error('could not spawn');
  await new Promise((resolve) => child.on('exit', resolve));
  return pid;
}

async function twoCommits(): Promise<{ first: string; second: string }> {
  await repo.write('a.txt', 'one\n');
  const first = await repo.commit('one');
  await repo.write('a.txt', 'two\n');
  const second = await repo.commit('two');
  return { first, second };
}

describe('createWorktree', () => {
  it('checks out the commit in a detached worktree under os.tmpdir()', async () => {
    const { first } = await twoCommits();
    const wt = await createWorktree(repo.dir, first);
    try {
      const tmp = await realpath(tmpdir());
      expect(wt.path.startsWith(tmp + sep)).toBe(true);
      expect(wt.path).toContain(`redgate-wt-${process.pid}-`);
      expect(await readFile(join(wt.path, 'a.txt'), 'utf8')).toBe('one\n');
      expect(await registeredWorktrees()).toContain(wt.path);
    } finally {
      await wt.remove();
    }
    expect(await exists(wt.path)).toBe(false);
    expect(await registeredWorktrees()).toEqual([repo.dir]);
  });

  it('remove() is idempotent', async () => {
    const { first } = await twoCommits();
    const wt = await createWorktree(repo.dir, first);
    await wt.remove();
    await expect(wt.remove()).resolves.toBeUndefined();
  });

  it('cleans up its temp directory when git worktree add fails', async () => {
    await twoCommits();
    const before = await registeredWorktrees();
    await expect(createWorktree(repo.dir, 'f'.repeat(40))).rejects.toThrow(RedgateError);
    expect(await registeredWorktrees()).toEqual(before);
  });
});

describe('withWorktrees', () => {
  it('removes every worktree after success', async () => {
    const { first, second } = await twoCommits();
    let seen: string[] = [];
    const result = await withWorktrees(repo.dir, [first, second], async ([a, b]) => {
      seen = [a, b].map((w) => w?.path ?? '');
      expect(await readFile(join(a?.path ?? '', 'a.txt'), 'utf8')).toBe('one\n');
      expect(await readFile(join(b?.path ?? '', 'a.txt'), 'utf8')).toBe('two\n');
      return 42;
    });
    expect(result).toBe(42);
    for (const path of seen) expect(await exists(path)).toBe(false);
    expect(await registeredWorktrees()).toEqual([repo.dir]);
  });

  it('removes every worktree when the callback throws', async () => {
    const { first, second } = await twoCommits();
    let seen: string[] = [];
    await expect(
      withWorktrees(repo.dir, [first, second], async (wts) => {
        seen = wts.map((w) => w.path);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(seen).toHaveLength(2);
    for (const path of seen) expect(await exists(path)).toBe(false);
    expect(await registeredWorktrees()).toEqual([repo.dir]);
  });

  it('removes already-created worktrees when a later one fails to be created', async () => {
    const { first } = await twoCommits();
    await expect(withWorktrees(repo.dir, [first, 'f'.repeat(40)], async () => 1)).rejects.toThrow();
    expect(await registeredWorktrees()).toEqual([repo.dir]);
  });
});


/**
 * Tests that plant dead-pid orphans use a private TMPDIR: other test files run redgate in
 * parallel, and their orphan sweep of the shared temp dir would delete the planted directory
 * while git is still creating it.
 */
function usePrivateTmpdir(): void {
  let previous: string | undefined;
  let privateDir = '';
  beforeEach(async () => {
    previous = process.env.TMPDIR;
    privateDir = await mkdtemp(join(tmpdir(), 'redgate-private-tmp-'));
    process.env.TMPDIR = privateDir;
  });
  afterEach(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(privateDir, { recursive: true, force: true });
  });
}

describe('pruneOrphanWorktrees', () => {
  usePrivateTmpdir();

  it('removes worktrees left behind by a dead redgate process and keeps live ones', async () => {
    const { first } = await twoCommits();
    const tmp = await realpath(tmpdir());
    const orphan = await mkdtemp(join(tmp, `redgate-wt-${await deadPid()}-`));
    const live = await mkdtemp(join(tmp, `redgate-wt-${process.pid}-`));
    const foreign = await mkdtemp(join(tmp, 'someone-else-'));
    extraDirs.push(orphan, live, foreign);
    await repo.git('worktree', 'add', '--detach', orphan, first);
    await repo.git('worktree', 'add', '--detach', live, first);
    await repo.git('worktree', 'add', '--detach', foreign, first);

    const removed = await pruneOrphanWorktrees(repo.dir);

    // Another test file running redgate in parallel may sweep the dead-pid directory first,
    // in which case git prunes the registration before we list it: both outcomes are correct.
    expect([[], [orphan]]).toContainEqual(removed);
    expect(await exists(orphan)).toBe(false);
    expect((await registeredWorktrees()).sort()).toEqual([foreign, live, repo.dir].sort());
  });

  it('prunes registrations whose directory was already deleted (crash after rm)', async () => {
    const { first } = await twoCommits();
    const tmp = await realpath(tmpdir());
    const orphan = await mkdtemp(join(tmp, `redgate-wt-${await deadPid()}-`));
    await repo.git('worktree', 'add', '--detach', orphan, first);
    await rm(orphan, { recursive: true, force: true });

    await pruneOrphanWorktrees(repo.dir);

    expect(await registeredWorktrees()).toEqual([repo.dir]);
  });
});

describe('detectPackageManager', () => {
  it.each([
    ['package-lock.json', { command: 'npm', args: ['ci', '--no-audit', '--no-fund'] }],
    ['pnpm-lock.yaml', { command: 'pnpm', args: ['install', '--frozen-lockfile'] }],
    ['yarn.lock', { command: 'yarn', args: ['install', '--frozen-lockfile'] }],
  ])('%s -> %j', async (lockfile, expected) => {
    await repo.write(lockfile, '\n');
    expect(await detectPackageManager(repo.dir)).toEqual({ lockfile, ...expected });
  });

  it('returns undefined without a root lockfile (nested ones are ignored)', async () => {
    await repo.write('packages/a/package-lock.json', '{}\n');
    expect(await detectPackageManager(repo.dir)).toBeUndefined();
  });
});

describe('provisionDependencies', () => {
  it('symlinks the repository node_modules when lockfiles are the same', async () => {
    const { first } = await twoCommits();
    await repo.write('node_modules/marker/index.js', 'export {};\n');
    const wt = await createWorktree(repo.dir, first);
    try {
      await provisionDependencies({ repoRoot: repo.dir, worktree: wt.path, lockfileSame: true });
      const link = join(wt.path, 'node_modules');
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readlink(link)).toBe(join(repo.dir, 'node_modules'));
    } finally {
      await wt.remove();
    }
    expect(await exists(join(repo.dir, 'node_modules', 'marker', 'index.js'))).toBe(true);
  });

  it('fails with an environment error when node_modules is missing', async () => {
    const { first } = await twoCommits();
    const wt = await createWorktree(repo.dir, first);
    try {
      await expect(
        provisionDependencies({ repoRoot: repo.dir, worktree: wt.path, lockfileSame: true }),
      ).rejects.toThrow(/node_modules/);
    } finally {
      await wt.remove();
    }
  });

  it('installs with the lockfile package manager when lockfiles differ', async () => {
    // A local file: dependency installs offline and leaves node_modules/local-dep behind.
    const pkg = { name: 'fixture', version: '1.0.0', private: true, dependencies: { 'local-dep': 'file:local-dep' } };
    const lock = {
      name: 'fixture',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'fixture', version: '1.0.0', dependencies: { 'local-dep': 'file:local-dep' } },
        'local-dep': { version: '1.0.0' },
        'node_modules/local-dep': { resolved: 'local-dep', link: true },
      },
    };
    await repo.write('local-dep/package.json', '{"name":"local-dep","version":"1.0.0"}\n');
    await repo.write('package.json', `${JSON.stringify(pkg)}\n`);
    await repo.write('package-lock.json', `${JSON.stringify(lock)}\n`);
    const sha = await repo.commit('npm project');
    const wt = await createWorktree(repo.dir, sha);
    try {
      await provisionDependencies({ repoRoot: repo.dir, worktree: wt.path, lockfileSame: false });
      expect((await lstat(join(wt.path, 'node_modules'))).isSymbolicLink()).toBe(false);
      expect(await exists(join(wt.path, 'node_modules', 'local-dep', 'package.json'))).toBe(true);
      expect(await exists(join(repo.dir, 'node_modules'))).toBe(false);
    } finally {
      await wt.remove();
    }
  });

  it('reports a failed install as an environment error', async () => {
    await repo.write('package.json', '{"name":"fixture","version":"1.0.0"}\n');
    await repo.write('package-lock.json', 'this is not json\n');
    const sha = await repo.commit('broken lockfile');
    const wt = await createWorktree(repo.dir, sha);
    try {
      const error = await provisionDependencies({ repoRoot: repo.dir, worktree: wt.path, lockfileSame: false }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RedgateError);
      expect((error as RedgateError).kind).toBe('environment');
      expect((error as RedgateError).message).toMatch(/npm ci/);
    } finally {
      await wt.remove();
    }
  });

  it('fails when lockfiles differ and there is no root lockfile', async () => {
    const { first } = await twoCommits();
    const wt = await createWorktree(repo.dir, first);
    try {
      await expect(
        provisionDependencies({ repoRoot: repo.dir, worktree: wt.path, lockfileSame: false }),
      ).rejects.toThrow(/no root lockfile/);
    } finally {
      await wt.remove();
    }
  });
});

describe('createWorktree: temp directory hygiene', () => {
  it('removes the mkdtemp directory when git worktree add fails', async () => {
    await twoCommits();
    const ours = async () =>
      (await readdir(tmpdir())).filter((name) => name.startsWith(`redgate-wt-${process.pid}-`));
    const before = await ours();
    await expect(createWorktree(repo.dir, 'f'.repeat(40))).rejects.toThrow(RedgateError);
    expect(await ours()).toEqual(before);
  });
});

describe('pruneOrphanWorktrees: unregistered leftovers', () => {
  usePrivateTmpdir();

  it('removes redgate temp dirs of dead processes even when no repository knows them', async () => {
    await twoCommits();
    const tmp = await realpath(tmpdir());
    const dead = await deadPid();
    const strayWorktree = await mkdtemp(join(tmp, `redgate-wt-${dead}-`));
    const strayReport = await mkdtemp(join(tmp, `redgate-report-${dead}-`));
    const liveReport = await mkdtemp(join(tmp, `redgate-report-${process.pid}-`));
    extraDirs.push(strayWorktree, strayReport, liveReport);

    await pruneOrphanWorktrees(repo.dir);

    expect(await exists(strayWorktree)).toBe(false);
    expect(await exists(strayReport)).toBe(false);
    expect(await exists(liveReport)).toBe(true);
  });
});
