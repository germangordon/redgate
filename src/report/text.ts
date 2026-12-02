import type { Report } from './types.js';

const short = (sha: string): string => sha.slice(0, 7);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Human-readable report. */
export function toText(report: Report): string {
  const lines: string[] = [];
  lines.push(
    `redgate check: base ${report.base.ref} (${short(report.base.sha)}) -> head ${report.head.ref} (${short(report.head.sha)}), merge-base ${short(report.mergeBase)}`,
  );

  const count = (category: string): number => report.scope.files.filter((f) => f.category === category).length;
  lines.push(
    `scope: ${report.scope.files.length} changed (prod ${count('prod')}, test ${count('test')}, testHelper ${count('testHelper')}, lockfile ${count('lockfile')}), ${report.scope.deleted.length} deleted, ${report.scope.lockfileSame ? 'lockfiles unchanged' : 'lockfiles changed'}`,
  );
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('findings: none');
  } else {
    lines.push('findings:');
    for (const f of report.findings) {
      const where = `${f.file}:${f.line}`;
      const test = f.test.length > 0 ? `  ${f.test.join(' > ')}` : '';
      lines.push(`  ${f.severity.padEnd(8)} ${f.rule}  ${where}${test}`);
      lines.push(`           ${f.message}`);
    }
  }
  lines.push('');

  const rbg = report.redBeforeGreen;
  if (rbg.status === 'skipped') {
    lines.push(`red-before-green: skipped (${rbg.reason})`);
  } else {
    const excluded = rbg.excluded?.length ?? 0;
    const note = excluded > 0 ? ` (${excluded} excluded by "redgate.run" in package.json)` : '';
    lines.push(`red-before-green: ran ${plural(rbg.tests.length, 'test')}${note}`);
    for (const t of rbg.tests) {
      lines.push(`  ${t.file}  ${t.test.join(' > ')}  base: ${t.base}  head: ${t.head}`);
    }
  }
  lines.push('');

  const verdict = report.ok ? 'OK' : 'FAIL';
  lines.push(`${verdict}: ${plural(report.summary.errors, 'error')}, ${plural(report.summary.warnings, 'warning')}`);
  return `${lines.join('\n')}\n`;
}
