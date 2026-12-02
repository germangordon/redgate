import { auditAssertions } from './audit/assertions.js';
import { resolveDiffScope } from './git/scope.js';
import { runRedBeforeGreen } from './rbg/redBeforeGreen.js';
import { buildReport } from './report/build.js';
import type { Report } from './report/types.js';

export interface CheckOptions {
  cwd: string;
  baseRef?: string;
  headRef?: string;
  signal?: AbortSignal;
}

/** Full pipeline: scope -> AST audit -> Red-Before-Green -> report. */
export async function runCheck(options: CheckOptions): Promise<Report> {
  const scope = await resolveDiffScope(options);
  const audit = await auditAssertions(scope, { signal: options.signal });
  const rbg = await runRedBeforeGreen({ scope, changedTests: audit.changedTests, signal: options.signal });
  return buildReport(scope, [...audit.findings, ...rbg.findings], rbg.redBeforeGreen);
}
