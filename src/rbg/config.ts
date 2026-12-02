import { posix } from 'node:path';
import { RedgateError } from '../errors.js';
import { readBlobText, type GitOptions } from '../git/git.js';
import type { Severity } from '../report/types.js';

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

export interface RedgateConfig {
  /** Repo-relative files/folders whose tests Red-Before-Green may execute; undefined = all. */
  run: string[] | undefined;
  /** Severity of `test-passes-on-base`. */
  passOnBase: Severity;
}

const KNOWN_KEYS = new Set(['run', 'passOnBase']);

/** Reads the `redgate` field of the root package.json of a commit (defaults when absent). */
export async function readRedgateConfig(cwd: string, sha: string, options: GitOptions = {}): Promise<RedgateConfig> {
  const defaults: RedgateConfig = { run: undefined, passOnBase: 'error' };
  const text = await readBlobText(cwd, sha, 'package.json', options);
  if (text === undefined) return defaults;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return defaults;
  }
  if (typeof pkg !== 'object' || pkg === null || !('redgate' in pkg)) return defaults;
  const config = (pkg as { redgate: unknown }).redgate;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid('"redgate" must be an object');
  const unknownKeys = Object.keys(config).filter((key) => !KNOWN_KEYS.has(key));
  if (unknownKeys.length > 0) throw invalid(`unknown key(s) ${unknownKeys.map((k) => `"${k}"`).join(', ')}`);

  const result: RedgateConfig = { ...defaults };
  if ('run' in config) {
    const run = (config as { run: unknown }).run;
    if (!Array.isArray(run)) throw invalid('"run" must be an array of paths');
    result.run = run.map(normalizeEntry);
  }
  if ('passOnBase' in config) {
    const value = (config as { passOnBase: unknown }).passOnBase;
    if (value !== 'error' && value !== 'warning') throw invalid('"passOnBase" must be "error" or "warning"');
    result.passOnBase = value;
  }
  return result;
}

/** `redgate.run` of a commit: the files or folders whose tests may run; undefined = no restriction. */
export async function readRunConfig(cwd: string, sha: string, options: GitOptions = {}): Promise<string[] | undefined> {
  return (await readRedgateConfig(cwd, sha, options)).run;
}

/** True when `path` is one of the configured files or lives under one of the configured folders. */
export function isIncluded(run: readonly string[] | undefined, path: string): boolean {
  if (run === undefined) return true;
  return run.some((entry) => {
    const prefix = entry.replace(/\/+$/, '');
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}
