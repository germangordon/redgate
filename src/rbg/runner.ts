import { readBlobText, type GitOptions } from '../git/git.js';

export type Runner = 'vitest' | 'playwright';

/** In order of preference when several are declared. */
export const SUPPORTED_RUNNERS: readonly Runner[] = ['vitest', 'playwright'];

const PACKAGE: Record<Runner, string> = { vitest: 'vitest', playwright: '@playwright/test' };

function hasDependency(pkg: Record<string, unknown>, name: string): boolean {
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field];
    if (typeof deps === 'object' && deps !== null && Object.hasOwn(deps, name)) return true;
  }
  return false;
}

/**
 * Detects the test runner declared in the root package.json of a commit.
 * Reading the commit (not the working tree) keeps the result deterministic.
 */
export async function detectRunner(cwd: string, sha: string, options: GitOptions = {}): Promise<Runner | undefined> {
  const text = await readBlobText(cwd, sha, 'package.json', options);
  if (text === undefined) return undefined;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) return undefined;
  return SUPPORTED_RUNNERS.find((runner) => hasDependency(pkg as Record<string, unknown>, PACKAGE[runner]));
}
