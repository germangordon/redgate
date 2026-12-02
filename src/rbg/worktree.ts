import { access, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { RedgateError } from '../errors.js';
import { run } from '../exec.js';
import { describe, git, type GitOptions } from '../git/git.js';

const PREFIX = 'redgate-wt-';
const ORPHAN_PATTERN = /^redgate-wt-(\d+)-/;
/** Every temp dir redgate creates embeds the pid of its creator. */
const TEMP_DIR_PATTERN = /^redgate-(?:wt|report)-(\d+)-/;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

export interface Worktree {
  /** Real (symlink-resolved) absolute path of the checkout. */
  path: string;
  /** Removes the checkout and its registration. Safe to call more than once. */
  remove(): Promise<void>;
}

async function tempRoot(): Promise<string> {
  return realpath(tmpdir());
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function prune(repoRoot: string): Promise<void> {
  await git(repoRoot, ['worktree', 'prune']).catch(() => undefined);
}

async function removeWorktreeAt(repoRoot: string, path: string): Promise<void> {
  // Cleanup must not be cancelled by the run's abort signal, so no signal is passed here.
  await git(repoRoot, ['worktree', 'remove', '--force', '--force', path]).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await prune(repoRoot);
}

/** Creates a detached worktree of `sha` in `os.tmpdir()/redgate-wt-<pid>-XXXX`. */
export async function createWorktree(repoRoot: string, sha: string, options: GitOptions = {}): Promise<Worktree> {
  const path = await mkdtemp(join(await tempRoot(), `${PREFIX}${process.pid}-`));
  try {
    await git(repoRoot, ['worktree', 'add', '--detach', '--quiet', path, sha], options);
  } catch (error) {
    await removeWorktreeAt(repoRoot, path);
    throw new RedgateError('environment', `cannot create worktree for ${sha}: ${describe(error)}`, { cause: error });
  }
  return { path, remove: () => removeWorktreeAt(repoRoot, path) };
}

/**
 * Creates one worktree per SHA, runs `fn`, and always removes every worktree
 * (also when creation of a later worktree or `fn` itself fails).
 */
export async function withWorktrees<T>(
  repoRoot: string,
  shas: readonly string[],
  fn: (worktrees: Worktree[]) => Promise<T>,
  options: GitOptions = {},
): Promise<T> {
  const worktrees: Worktree[] = [];
  try {
    for (const sha of shas) worktrees.push(await createWorktree(repoRoot, sha, options));
    return await fn(worktrees);
  } finally {
    for (const wt of worktrees) await wt.remove();
    await prune(repoRoot);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes worktrees left behind by redgate processes that are no longer running
 * (e.g. killed with SIGKILL). Returns the removed paths.
 */
export async function pruneOrphanWorktrees(repoRoot: string): Promise<string[]> {
  await prune(repoRoot);
  const root = await tempRoot();
  const out = await git(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  const paths = out
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));

  const removed: string[] = [];
  for (const path of paths) {
    const match = ORPHAN_PATTERN.exec(basename(path));
    if (!match?.[1] || dirname(path) !== root) continue;
    if (isAlive(Number(match[1]))) continue;
    await removeWorktreeAt(repoRoot, path);
    removed.push(path);
  }

  // Leftovers no repository knows about (e.g. a SIGKILLed run whose repo was deleted since).
  for (const name of await readdir(root)) {
    const match = TEMP_DIR_PATTERN.exec(name);
    if (!match?.[1] || isAlive(Number(match[1]))) continue;
    await rm(join(root, name), { recursive: true, force: true });
  }
  return removed;
}

export interface PackageManager {
  lockfile: string;
  command: string;
  args: string[];
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  { lockfile: 'pnpm-lock.yaml', command: 'pnpm', args: ['install', '--frozen-lockfile'] },
  { lockfile: 'yarn.lock', command: 'yarn', args: ['install', '--frozen-lockfile'] },
  { lockfile: 'package-lock.json', command: 'npm', args: ['ci', '--no-audit', '--no-fund'] },
];

/** Picks the package manager from the lockfile at the root of `dir`. */
export async function detectPackageManager(dir: string): Promise<PackageManager | undefined> {
  for (const pm of PACKAGE_MANAGERS) {
    if (await exists(join(dir, pm.lockfile))) return { ...pm, args: [...pm.args] };
  }
  return undefined;
}

/** Child-process env without the parent's vitest worker variables. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('VITEST') && !key.startsWith('TINYPOOL')) env[key] = value;
  }
  return env;
}

export interface ProvisionOptions extends GitOptions {
  repoRoot: string;
  worktree: string;
  lockfileSame: boolean;
}

/**
 * Makes dependencies available in a worktree: reuse the repository's node_modules when
 * lockfiles are identical, otherwise install with the root lockfile's package manager.
 */
export async function provisionDependencies(options: ProvisionOptions): Promise<void> {
  const { repoRoot, worktree, lockfileSame } = options;
  if (lockfileSame) {
    const source = join(repoRoot, 'node_modules');
    if (!(await exists(source))) {
      throw new RedgateError(
        'environment',
        `node_modules not found at the repository root; install dependencies before running redgate`,
      );
    }
    await symlink(source, join(worktree, 'node_modules'), 'dir');
    return;
  }

  const pm = await detectPackageManager(worktree);
  if (!pm) {
    throw new RedgateError(
      'environment',
      'lockfiles differ between base and head but there is no root lockfile to install from',
    );
  }
  try {
    await run(pm.command, pm.args, {
      cwd: worktree,
      env: childEnv(),
      timeoutMs: INSTALL_TIMEOUT_MS,
      signal: options.signal,
    });
  } catch (error) {
    throw new RedgateError(
      'environment',
      `"${pm.command} ${pm.args.join(' ')}" failed in a worktree: ${describe(error)}`,
      { cause: error },
    );
  }
}
