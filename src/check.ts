import { auditAssertions } from './audit/assertions.js';
import { applyAcknowledgements, readAcknowledgements } from './git/acks.js';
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
  const acks = await readAcknowledgements(scope.cwd, scope.mergeBaseSha, scope.headSha, { signal: options.signal });
  const findings = applyAcknowledgements([...audit.findings, ...rbg.findings], acks);
  return buildReport(scope, findings, rbg.redBeforeGreen);
}
