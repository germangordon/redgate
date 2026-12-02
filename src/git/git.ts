import { RedgateError } from '../errors.js';
import { run, runBuffer, RunError } from '../exec.js';

const GIT_TIMEOUT_MS = 60_000;

export interface GitOptions {
  signal?: AbortSignal;
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
}

/** Runs git with an argv array (no shell) and returns stdout as text. */
export async function git(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
    signal: options.signal,
  });
  return stdout;
}

/** Runs git and returns stdout as raw bytes. */
export async function gitBuffer(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
  const { stdout } = await runBuffer('git', args, {
    cwd,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
    signal: options.signal,
  });
  return stdout;
}

/** Absolute path of the repository toplevel containing `cwd`. */
export async function repoToplevel(cwd: string, options: GitOptions = {}): Promise<string> {
  try {
    return (await git(cwd, ['rev-parse', '--show-toplevel'], options)).trim();
  } catch (error) {
    throw new RedgateError('environment', `not a git repository: ${describe(error)}`, { cause: error });
  }
}

/**
 * Resolves a user-supplied ref to a commit SHA.
 * `--end-of-options` guarantees the ref is never parsed as an option.
 */
export async function resolveCommit(
  cwd: string,
  ref: string,
  label: string,
  options: GitOptions = {},
): Promise<string> {
  try {
    const out = await git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], options);
    const sha = out.trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) {
      throw new Error(`unexpected rev-parse output ${JSON.stringify(sha)}`);
    }
    return sha;
  } catch (error) {
    throw new RedgateError(
      'environment',
      `cannot resolve ${label} ref "${ref}" to a commit (does it exist? a repository with a single commit has no HEAD~1)`,
      { cause: error },
    );
  }
}

export async function mergeBase(cwd: string, a: string, b: string, options: GitOptions = {}): Promise<string> {
  try {
    return (await git(cwd, ['merge-base', a, b], options)).trim();
  } catch (error) {
    throw new RedgateError('environment', `no merge-base between ${a} and ${b}: ${describe(error)}`, {
      cause: error,
    });
  }
}

/** Every file path in a commit's tree. */
export async function listTree(cwd: string, sha: string, options: GitOptions = {}): Promise<string[]> {
  const out = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', sha], options);
  return out.split('\0').filter((p) => p.length > 0);
}

/** Raw bytes of `<sha>:<path>`. */
export async function showBlob(cwd: string, sha: string, path: string, options: GitOptions = {}): Promise<Buffer> {
  return gitBuffer(cwd, ['show', `${sha}:${path}`], options);
}

/** Text of `<sha>:<path>`, or `undefined` if the path does not exist in that commit. */
export async function readBlobText(
  cwd: string,
  sha: string,
  path: string,
  options: GitOptions = {},
): Promise<string | undefined> {
  try {
    return (await showBlob(cwd, sha, path, options)).toString('utf8');
  } catch (error) {
    if (error instanceof RunError && !error.aborted && !error.timedOut) return undefined;
    throw error;
  }
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
