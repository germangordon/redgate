import { diffTestFile } from '../ast/diff.js';
import { extractTests, type ExtractedTest } from '../ast/extract.js';
import { readBlobText, type GitOptions } from '../git/git.js';
import type { DiffScope } from '../git/scope.js';
import type { Finding } from '../report/types.js';

export interface ChangedTest {
  /** Repo-relative path of the test file at head. */
  file: string;
  test: ExtractedTest;
}

export interface AssertionAudit {
  findings: Finding[];
  /** New or modified runnable tests at head: the input of Red-Before-Green. */
  changedTests: ChangedTest[];
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;

export function isTestCodeFile(path: string): boolean {
  return CODE_FILE.test(path);
}

async function extractAt(scope: DiffScope, sha: string, path: string, options: GitOptions) {
  const text = await readBlobText(scope.cwd, sha, path, options);
  return text === undefined ? undefined : extractTests(text, path);
}

/** Runs the AST diff over every changed or deleted test file in the scope. */
export async function auditAssertions(scope: DiffScope, options: GitOptions = {}): Promise<AssertionAudit> {
  const findings: Finding[] = [];
  const changedTests: ChangedTest[] = [];

  for (const file of scope.byCategory.test) {
    if (!isTestCodeFile(file.path)) continue;
    // Copies keep their source in place, so a copied file is new tests, not a move.
    const basePath = file.status === 'A' || file.status === 'C' ? undefined : (file.previousPath ?? file.path);
    const base = basePath === undefined ? undefined : await extractAt(scope, scope.mergeBaseSha, basePath, options);
    const head = await extractAt(scope, scope.headSha, file.path, options);
    const result = diffTestFile({ file: file.path, base, head });
    findings.push(...result.findings);
    for (const test of result.changedTests) changedTests.push({ file: file.path, test });
  }

  for (const file of scope.deleted) {
    if (file.category !== 'test' || !isTestCodeFile(file.path)) continue;
    const base = await extractAt(scope, scope.mergeBaseSha, file.path, options);
    findings.push(...diffTestFile({ file: file.path, base, head: undefined }).findings);
  }

  return { findings, changedTests };
}
