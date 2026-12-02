import type { Finding } from '../report/types.js';
import type { Assertion, ExtractedTest } from './extract.js';

export interface DiffTestFileInput {
  /** Repo-relative path reported in findings (head path, or the deleted path). */
  file: string;
  /** Tests at merge-base; undefined when the file is new. */
  base: ExtractedTest[] | undefined;
  /** Tests at head; undefined when the file was deleted. */
  head: ExtractedTest[] | undefined;
}

export interface DiffTestFileResult {
  findings: Finding[];
  /** Head tests that are new or whose body changed, excluding skipped/todo ones. */
  changedTests: ExtractedTest[];
}

const EXACT = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toBeNull',
  'toBeUndefined',
  'toBeNaN',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveBeenCalledTimes',
  'toHaveReturnedWith',
  'toHaveLastReturnedWith',
  'toHaveNthReturnedWith',
  'toHaveLength',
  'toBeCloseTo',
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
  // Playwright Test
  'toHaveText',
  'toHaveValue',
  'toHaveValues',
  'toHaveURL',
  'toHaveTitle',
  'toHaveCount',
  'toHaveScreenshot',
  'toMatchAriaSnapshot',
]);

const EXISTENCE = new Set([
  'toBeDefined',
  'toBeTruthy',
  'toBeFalsy',
  'toHaveBeenCalled',
  'toHaveReturned',
  // Playwright Test: only checks that an element is there
  'toBeVisible',
  'toBeAttached',
  'toBeHidden',
]);

/** 3 = exact value, 2 = partial/structural, 1 = existence/truthiness. */
export function matcherTier(matcher: string, argCount: number, negated: boolean): 1 | 2 | 3 {
  if (negated) return 1;
  if (matcher === 'toThrow' || matcher === 'toThrowError') return argCount > 0 ? 3 : 1;
  if (matcher === 'toHaveProperty' || matcher === 'toHaveAttribute') return argCount >= 2 ? 3 : 2;
  if (EXACT.has(matcher)) return 3;
  if (EXISTENCE.has(matcher)) return 1;
  return 2;
}

function tierOf(a: Assertion): number {
  return matcherTier(a.matcher, a.args.length, a.negated);
}

function matcherLabel(a: Assertion): string {
  return a.negated ? `not.${a.matcher}` : a.matcher;
}

export function renderAssertion(a: Assertion): string {
  const head = a.modifiers.includes('soft') ? 'expect.soft' : a.modifiers.includes('poll') ? 'expect.poll' : 'expect';
  const chain: string[] = a.modifiers.filter((m) => m === 'resolves' || m === 'rejects');
  if (a.negated) chain.push('not');
  return `${head}(${a.subject})${chain.map((m) => `.${m}`).join('')}.${a.matcher}(${a.args.join(', ')})`;
}

function sameAssertion(a: Assertion, b: Assertion): boolean {
  return (
    a.subject === b.subject &&
    a.matcher === b.matcher &&
    a.negated === b.negated &&
    a.modifiers.join('.') === b.modifiers.join('.') &&
    a.args.join('\0') === b.args.join('\0')
  );
}

function diffAssertions(file: string, base: ExtractedTest, head: ExtractedTest): Finding[] {
  const findings: Finding[] = [];
  const pendingBase = [...base.assertions];
  const pendingHead = [...head.assertions];

  const take = (predicate: (b: Assertion, h: Assertion) => boolean): Array<[Assertion, Assertion]> => {
    const pairs: Array<[Assertion, Assertion]> = [];
    for (let i = 0; i < pendingBase.length; ) {
      const b = pendingBase[i];
      const j = b === undefined ? -1 : pendingHead.findIndex((h) => predicate(b, h));
      if (b !== undefined && j >= 0) {
        const [h] = pendingHead.splice(j, 1);
        pendingBase.splice(i, 1);
        if (h !== undefined) pairs.push([b, h]);
      } else {
        i += 1;
      }
    }
    return pairs;
  };

  take(sameAssertion);
  const pairs = [...take((b, h) => b.subject === h.subject), ...take(() => true)];
  pairs.sort((x, y) => x[1].line - y[1].line);

  for (const [b, h] of pairs) {
    if (tierOf(h) < tierOf(b)) {
      findings.push({
        rule: 'assertion-weakened',
        severity: 'error',
        file,
        line: h.line,
        test: head.name,
        message: `assertion weakened: ${renderAssertion(b)} -> ${renderAssertion(h)}`,
        details: { from: matcherLabel(b), to: matcherLabel(h) },
      });
    }
  }
  for (const b of pendingBase) {
    findings.push({
      rule: 'assertion-removed',
      severity: 'error',
      file,
      line: head.line,
      test: head.name,
      message: `assertion removed: ${renderAssertion(b)}`,
    });
  }
  return findings;
}

function newBareExpects(file: string, base: ExtractedTest | undefined, head: ExtractedTest): Finding[] {
  const remaining = [...(base?.bareExpects ?? [])];
  const findings: Finding[] = [];
  for (const bare of head.bareExpects) {
    const i = remaining.findIndex((b) => b.subject === bare.subject);
    if (i >= 0) {
      remaining.splice(i, 1);
      continue;
    }
    findings.push({
      rule: 'expect-without-matcher',
      severity: 'error',
      file,
      line: bare.line,
      test: head.name,
      message: `expect(${bare.subject}) has no matcher, so it asserts nothing`,
    });
  }
  return findings;
}

const keyOf = (t: ExtractedTest): string => t.name.join('\0');

export function diffTestFile(input: DiffTestFileInput): DiffTestFileResult {
  const { file } = input;
  const findings: Finding[] = [];
  const changedTests: ExtractedTest[] = [];

  const baseByKey = new Map<string, ExtractedTest[]>();
  for (const t of input.base ?? []) {
    const list = baseByKey.get(keyOf(t)) ?? [];
    list.push(t);
    baseByKey.set(keyOf(t), list);
  }

  for (const head of input.head ?? []) {
    const base = baseByKey.get(keyOf(head))?.shift();
    const testFinding = (rule: 'test-skipped' | 'test-only' | 'test-todo', message: string): void => {
      findings.push({ rule, severity: 'error', file, line: head.line, test: head.name, message });
    };

    if (head.modifiers.skip && !base?.modifiers.skip) testFinding('test-skipped', 'test is now skipped');
    if (head.modifiers.only && !base?.modifiers.only) {
      testFinding('test-only', 'test is focused with .only, so every other test is skipped');
    }
    if (head.modifiers.todo && !base?.modifiers.todo) testFinding('test-todo', 'test is now a todo');

    if (base && !head.modifiers.todo) findings.push(...diffAssertions(file, base, head));
    findings.push(...newBareExpects(file, base, head));

    const runnable = !head.modifiers.skip && !head.modifiers.todo;
    if (runnable && (!base || base.body !== head.body)) changedTests.push(head);
  }

  for (const leftovers of baseByKey.values()) {
    for (const base of leftovers) {
      const wasInactive = base.modifiers.skip || base.modifiers.todo;
      findings.push({
        rule: 'test-removed',
        severity: wasInactive ? 'warning' : 'error',
        file,
        line: base.line,
        test: base.name,
        message: wasInactive ? 'test removed (it was already skipped or todo)' : 'test removed',
      });
    }
  }

  return { findings, changedTests };
}
