import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Root of the redgate repository (two levels above test/helpers). */
export const REDGATE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export interface TestRepo {
  /** Real (symlink-resolved) path of the repository. */
  dir: string;
  git(...args: string[]): Promise<string>;
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  /** Stages everything and commits; returns the new commit SHA. */
  commit(message: string): Promise<string>;
  /** Symlinks redgate's own node_modules into the repo (gitignored), so vitest is available. */
  linkNodeModules(): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createRepo(): Promise<TestRepo> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'redgate-test-')));

  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', args, {
      cwd: dir,
      env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  };

  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Redgate Test');
  await git('config', 'user.email', 'redgate-test@example.invalid');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.autocrlf', 'false');

  return {
    dir,
    git,
    async write(path, content) {
      const abs = join(dir, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    },
    async remove(path) {
      await rm(join(dir, path), { recursive: true, force: true });
    },
    async move(from, to) {
      const target = join(dir, to);
      await mkdir(dirname(target), { recursive: true });
      await rename(join(dir, from), target);
    },
    async commit(message) {
      await git('add', '-A');
      await git('commit', '-q', '--allow-empty', '-m', message);
      return (await git('rev-parse', 'HEAD')).trim();
    },
    async linkNodeModules() {
      await symlink(join(REDGATE_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
