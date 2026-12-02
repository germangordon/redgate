import { RULES, type Finding, type Rule } from '../report/types.js';
import { git, type GitOptions } from './git.js';

/** An intentional finding declared in a commit message of the PR. */
export interface Acknowledgement {
  rule: Rule;
  file: string;
  /** describe titles ... test title; undefined acknowledges every test of the rule in the file. */
  test: string[] | undefined;
}

const TRAILER = /^redgate-allow:\s*(\S+)\s+(\S+)(?:\s+::\s+(.+?))?\s*$/i;
const KNOWN_RULES = new Set<string>(RULES);

function compare(a: Acknowledgement, b: Acknowledgement): number {
  const key = (x: Acknowledgement): string => [x.rule, x.file, (x.test ?? []).join('\0')].join('\u0001');
  const ka = key(a);
  const kb = key(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Reads `Redgate-Allow: <rule> <file> [:: <describe> > <test>]` lines from the messages of the
 * commits in `base..head`. File paths cannot contain spaces. Malformed lines are ignored.
 */
export async function readAcknowledgements(
  cwd: string,
  base: string,
  head: string,
  options: GitOptions = {},
): Promise<Acknowledgement[]> {
  const out = await git(cwd, ['log', '--format=%B%x00', `${base}..${head}`], options);
  const seen = new Set<string>();
  const acks: Acknowledgement[] = [];
  for (const line of out.split(/[\0\n]/)) {
    const match = TRAILER.exec(line.trim());
    if (!match) continue;
    const [, rule, file, test] = match;
    if (rule === undefined || file === undefined || !KNOWN_RULES.has(rule)) continue;
    const ack: Acknowledgement = {
      rule: rule as Rule,
      file,
      test: test === undefined ? undefined : test.split(' > ').map((t) => t.trim()),
    };
    const key = JSON.stringify(ack);
    if (seen.has(key)) continue;
    seen.add(key);
    acks.push(ack);
  }
  return acks.sort(compare);
}

function matches(ack: Acknowledgement, f: Finding): boolean {
  if (ack.rule !== f.rule || ack.file !== f.file) return false;
  return ack.test === undefined || ack.test.join('\0') === f.test.join('\0');
}

/** Acknowledged errors become warnings, flagged with `details.acknowledged`. */
export function applyAcknowledgements(findings: readonly Finding[], acks: readonly Acknowledgement[]): Finding[] {
  return findings.map((f) => {
    if (f.severity !== 'error' || !acks.some((ack) => matches(ack, f))) return f;
    return {
      ...f,
      severity: 'warning',
      message: `${f.message} (acknowledged with Redgate-Allow)`,
      details: { ...f.details, acknowledged: 'true' },
    };
  });
}
