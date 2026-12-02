import { posix } from 'node:path';
import { RedgateError } from '../errors.js';
import { readBlobText, type GitOptions } from '../git/git.js';

function invalid(detail: string): RedgateError {
  return new RedgateError('environment', `invalid "redgate" config in package.json: ${detail}`);
}

function normalizeEntry(entry: unknown): string {
  if (typeof entry !== 'string' || entry.trim() === '') throw invalid('"run" entries must be non-empty strings');
  const normalized = posix.normalize(entry.replaceAll('\\', '/'));
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
    throw invalid(`"${entry}" must be a path inside the repository`);
  }
  return normalized;
}

/**
 * Reads `redgate.run` from the root package.json of a commit: the repo-relative files or folders
 * whose tests Red-Before-Green may execute. `undefined` means no restriction.
 */
export async function readRunConfig(cwd: string, sha: string, options: GitOptions = {}): Promise<string[] | undefined> {
  const text = await readBlobText(cwd, sha, 'package.json', options);
  if (text === undefined) return undefined;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof pkg !== 'object' || pkg === null || !('redgate' in pkg)) return undefined;
  const config = (pkg as { redgate: unknown }).redgate;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid('"redgate" must be an object');
  const unknownKeys = Object.keys(config).filter((key) => key !== 'run');
  if (unknownKeys.length > 0) throw invalid(`unknown key(s) ${unknownKeys.map((k) => `"${k}"`).join(', ')}`);
  if (!('run' in config)) return undefined;
  const run = (config as { run: unknown }).run;
  if (!Array.isArray(run)) throw invalid('"run" must be an array of paths');
  return run.map(normalizeEntry);
}

/** True when `path` is one of the configured files or lives under one of the configured folders. */
export function isIncluded(run: readonly string[] | undefined, path: string): boolean {
  if (run === undefined) return true;
  return run.some((entry) => {
    const prefix = entry.replace(/\/+$/, '');
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}
