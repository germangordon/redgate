import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { RedgateError } from '../errors.js';
import { git, listTree, mergeBase, repoToplevel, resolveCommit, showBlob, type GitOptions } from './git.js';

export type FileCategory = 'prod' | 'test' | 'testHelper' | 'lockfile';
export type ChangeStatus = 'A' | 'M' | 'R' | 'C' | 'T';

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  category: FileCategory;
  /** Only present for renames (R) and copies (C). */
  previousPath?: string;
}

export interface DeletedFile {
  path: string;
  category: FileCategory;
}

export interface DiffScope {
  /** Repository toplevel. Never serialized into reports. */
  cwd: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  /** Added/modified/renamed/copied/type-changed files, sorted by path. */
  files: ChangedFile[];
  /** Deleted files, sorted by path. */
  deleted: DeletedFile[];
  byCategory: Record<FileCategory, ChangedFile[]>;
  /** True when every lockfile is byte-identical between merge-base and head. */
  lockfileSame: boolean;
}

export interface ResolveDiffScopeOptions extends GitOptions {
  cwd: string;
  baseRef?: string;
  headRef?: string;
}

const LOCKFILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
const HELPER_DIRS = new Set(['test', 'tests', 'fixtures', '__fixtures__', 'helpers']);
const HELPER_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.json']);

export function isLockfile(path: string): boolean {
  return LOCKFILES.has(posix.basename(path));
}

/** Classifies a repo-relative path. Order: lockfile, test, testHelper, prod. */
export function classifyPath(path: string): FileCategory {
  const normalized = path.replaceAll('\\', '/');
  const base = posix.basename(normalized);
  const dirs = posix.dirname(normalized).split('/');

  if (LOCKFILES.has(base)) return 'lockfile';
  if (base.includes('.test.') || base.includes('.spec.') || dirs.includes('__tests__')) return 'test';
  if (HELPER_EXTENSIONS.has(posix.extname(base)) && dirs.some((d) => HELPER_DIRS.has(d))) {
    return 'testHelper';
  }
  return 'prod';
}

interface RawChange {
  status: string;
  path: string;
  previousPath?: string;
}

/** Parses `git diff --name-status -z` output. */
function parseNameStatus(out: string): RawChange[] {
  const tokens = out.split('\0');
  const changes: RawChange[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (status === undefined || status === '') {
      i += 1;
      continue;
    }
    const letter = status.charAt(0);
    if (letter === 'R' || letter === 'C') {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from === undefined || to === undefined) {
        throw new RedgateError('environment', `malformed git diff output near status ${status}`);
      }
      changes.push({ status: letter, path: to, previousPath: from });
      i += 3;
    } else {
      const path = tokens[i + 1];
      if (path === undefined) {
        throw new RedgateError('environment', `malformed git diff output near status ${status}`);
      }
      changes.push({ status: letter, path });
      i += 2;
    }
  }
  return changes;
}

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

async function lockfileDigests(cwd: string, sha: string, options: GitOptions): Promise<Map<string, string>> {
  const lockfiles = (await listTree(cwd, sha, options)).filter(isLockfile);
  const digests = new Map<string, string>();
  for (const path of lockfiles) {
    const bytes = await showBlob(cwd, sha, path, options);
    digests.set(path, createHash('sha256').update(bytes).digest('hex'));
  }
  return digests;
}

async function compareLockfiles(cwd: string, a: string, b: string, options: GitOptions): Promise<boolean> {
  const [left, right] = await Promise.all([lockfileDigests(cwd, a, options), lockfileDigests(cwd, b, options)]);
  if (left.size !== right.size) return false;
  for (const [path, digest] of left) {
    if (right.get(path) !== digest) return false;
  }
  return true;
}

export async function resolveDiffScope(options: ResolveDiffScopeOptions): Promise<DiffScope> {
  const baseRef = options.baseRef ?? 'HEAD~1';
  const headRef = options.headRef ?? 'HEAD';
  const gitOptions: GitOptions = { signal: options.signal };

  const cwd = await repoToplevel(options.cwd, gitOptions);
  const baseSha = await resolveCommit(cwd, baseRef, 'base', gitOptions);
  const headSha = await resolveCommit(cwd, headRef, 'head', gitOptions);
  const mergeBaseSha = await mergeBase(cwd, baseSha, headSha, gitOptions);

  const out = await git(
    cwd,
    ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', `${baseSha}...${headSha}`],
    gitOptions,
  );

  const files: ChangedFile[] = [];
  const deleted: DeletedFile[] = [];
  for (const change of parseNameStatus(out)) {
    const category = classifyPath(change.path);
    if (change.status === 'D') {
      deleted.push({ path: change.path, category });
      continue;
    }
    if (!['A', 'M', 'R', 'C', 'T'].includes(change.status)) {
      throw new RedgateError('environment', `unsupported git diff status "${change.status}" for ${change.path}`);
    }
    const file: ChangedFile = { path: change.path, status: change.status as ChangeStatus, category };
    if (change.previousPath !== undefined) file.previousPath = change.previousPath;
    files.push(file);
  }
  files.sort(byPath);
  deleted.sort(byPath);

  const byCategory: Record<FileCategory, ChangedFile[]> = { prod: [], test: [], testHelper: [], lockfile: [] };
  for (const file of files) byCategory[file.category].push(file);

  const lockfileSame = await compareLockfiles(cwd, mergeBaseSha, headSha, gitOptions);

  return { cwd, baseRef, headRef, baseSha, headSha, mergeBaseSha, files, deleted, byCategory, lockfileSame };
}
