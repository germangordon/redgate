import { describe, expect, it } from 'vitest';
import { extractTests, type ExtractedTest } from '../../src/ast/extract.js';

function names(tests: ExtractedTest[]): string[] {
  return tests.map((t) => t.name.join(' > '));
}

function only(tests: ExtractedTest[], name: string): ExtractedTest {
  const found = tests.find((t) => t.name.join(' > ') === name);
  if (!found) throw new Error(`test ${name} not found in ${names(tests).join(', ')}`);
  return found;
}

describe('extractTests: test discovery', () => {
  it('finds tests at top level and nested in describes with full name paths', () => {
    const source = `
import { describe, it, test, expect } from 'vitest';
test('top', () => { expect(1).toBe(1); });
describe('outer', () => {
  it('a', () => {});
  describe("inner", () => {
    test(\`b\`, async () => {});
  });
});
suite('s', function () { it('c', function () {}); });
`;
    const tests = extractTests(source, 'x.test.ts');
    expect(names(tests)).toEqual(['top', 'outer > a', 'outer > inner > b', 's > c']);
    expect(tests.map((t) => t.line)).toEqual([3, 5, 7, 10]);
  });

  it('records skip, only and todo from members, x/f aliases and inherited describes', () => {
    const source = `
it.skip('s1', () => {});
xit('s2', () => {});
xtest('s3', () => {});
test.only('o1', () => {});
fit('o2', () => {});
it.todo('t1');
test.concurrent.skip('s4', () => {});
describe.skip('ds', () => { it('child', () => {}); });
xdescribe('dx', () => { it('child', () => {}); });
fdescribe('df', () => { it('child', () => {}); });
describe.only('do', () => { describe('deep', () => { it('child', () => {}); }); });
describe.todo('dt', () => { it('child', () => {}); });
it('plain', () => {});
`;
    const tests = extractTests(source, 'x.test.ts');
    const flags = Object.fromEntries(
      tests.map((t) => [t.name.join(' > '), [t.modifiers.skip, t.modifiers.only, t.modifiers.todo]]),
    );
    expect(flags).toEqual({
      s1: [true, false, false],
      s2: [true, false, false],
      s3: [true, false, false],
      o1: [false, true, false],
      o2: [false, true, false],
      t1: [false, false, true],
      s4: [true, false, false],
      'ds > child': [true, false, false],
      'dx > child': [true, false, false],
      'df > child': [false, true, false],
      'do > deep > child': [false, true, false],
      'dt > child': [false, false, true],
      plain: [false, false, false],
    });
  });

  it('accepts options objects and timeouts around the callback', () => {
    const source = `
test('opts', { timeout: 10 }, () => { expect(a).toBe(1); });
test('timeout', () => { expect(b).toBe(2); }, 5000);
`;
    const tests = extractTests(source, 'x.test.ts');
    expect(names(tests)).toEqual(['opts', 'timeout']);
    expect(tests.map((t) => t.assertions.length)).toEqual([1, 1]);
  });

  it('uses the source text as name for non-literal titles and ignores each/extend', () => {
    const source = `
describe(Foo.name, () => { it('works', () => {}); });
test.each([[1], [2]])('case %s', (n) => { expect(n).toBeDefined(); });
const myTest = test.extend({});
myTest('custom', () => {});
`;
    const tests = extractTests(source, 'x.test.ts');
    expect(names(tests)).toEqual(['Foo.name > works']);
  });

  it('does not treat unrelated calls named like methods as tests', () => {
    const source = `
const re = /x/; re.test('abc');
obj.it('nope', () => {});
`;
    expect(extractTests(source, 'x.test.ts')).toEqual([]);
  });

  it('parses tsx and js files', () => {
    const tsx = `test('renders', () => { expect(render(<Button label="x" />)).toBeTruthy(); });`;
    const js = `it('js', function () { expect(require('./a')).toEqual({}); });`;
    expect(extractTests(tsx, 'Button.test.tsx')[0]?.assertions[0]?.matcher).toBe('toBeTruthy');
    expect(extractTests(js, 'a.test.js')[0]?.assertions[0]?.matcher).toBe('toEqual');
  });
});

describe('extractTests: assertions', () => {
  it('extracts subject, matcher, negation, modifiers and args', () => {
    const source = `
test('t', async () => {
  expect(sum(1, 2)).toBe(3);
  expect(user).not.toEqual({ id: 1 });
  await expect(load()).resolves.toMatchObject({ ok: true });
  await expect(fail()).rejects.not.toThrow('boom');
  expect.soft(value).toBeDefined();
  expect(fn).toHaveBeenCalledWith(1,   'two');
});
`;
    const [t] = extractTests(source, 'x.test.ts');
    expect(t?.assertions).toEqual([
      { subject: 'sum(1, 2)', matcher: 'toBe', negated: false, modifiers: [], args: ['3'], line: 3 },
      { subject: 'user', matcher: 'toEqual', negated: true, modifiers: [], args: ['{ id: 1 }'], line: 4 },
      {
        subject: 'load()',
        matcher: 'toMatchObject',
        negated: false,
        modifiers: ['resolves'],
        args: ['{ ok: true }'],
        line: 5,
      },
      { subject: 'fail()', matcher: 'toThrow', negated: true, modifiers: ['rejects'], args: ["'boom'"], line: 6 },
      { subject: 'value', matcher: 'toBeDefined', negated: false, modifiers: ['soft'], args: [], line: 7 },
      { subject: 'fn', matcher: 'toHaveBeenCalledWith', negated: false, modifiers: [], args: ['1', "'two'"], line: 8 },
    ]);
    expect(t?.bareExpects).toEqual([]);
  });

  it('normalizes comments and whitespace in subjects and args', () => {
    const a = extractTests(`test('t', () => { expect( sum(1,2) /* c */ ).toBe( 3 ); });`, 'x.test.ts');
    const b = extractTests(`test('t', () => {\n  expect(sum(1, 2)).toBe(3); // ok\n});`, 'x.test.ts');
    expect(a[0]?.assertions[0]?.subject).toBe(b[0]?.assertions[0]?.subject);
    expect(a[0]?.assertions[0]?.args).toEqual(b[0]?.assertions[0]?.args);
  });

  it('detects expect(...) without a matcher call', () => {
    const source = `
test('bare', () => {
  expect(a);
  expect(b).not;
  expect(c).toBe;
  expect(d).toBe(1);
});
`;
    const [t] = extractTests(source, 'x.test.ts');
    expect(t?.bareExpects).toEqual([
      { subject: 'a', line: 3 },
      { subject: 'b', line: 4 },
      { subject: 'c', line: 5 },
    ]);
    expect(t?.assertions.map((a) => a.subject)).toEqual(['d']);
  });

  it('ignores expect.assertions / expect.hasAssertions and asymmetric matchers as subjects', () => {
    const source = `
test('t', () => {
  expect.assertions(1);
  expect.hasAssertions();
  expect(obj).toEqual(expect.objectContaining({ a: 1 }));
});
`;
    const [t] = extractTests(source, 'x.test.ts');
    expect(t?.assertions).toHaveLength(1);
    expect(t?.assertions[0]?.args).toEqual(['expect.objectContaining({ a: 1 })']);
    expect(t?.bareExpects).toEqual([]);
  });

  it('collects assertions inside nested callbacks of the test', () => {
    const source = `
test('t', () => {
  items.forEach((item) => { expect(item).toBeTruthy(); });
});
`;
    const [t] = extractTests(source, 'x.test.ts');
    expect(t?.assertions.map((a) => a.matcher)).toEqual(['toBeTruthy']);
  });

  it('exposes a normalized body that ignores formatting and comments', () => {
    const a = extractTests(`test('t', () => { expect(x).toBe(1) });`, 'x.test.ts');
    const b = extractTests(`test('t', () => {\n  // comment\n  expect(x).toBe(1);\n});`, 'x.test.ts');
    const c = extractTests(`test('t', () => { expect(x).toBe(2); });`, 'x.test.ts');
    expect(a[0]?.body).toBe(b[0]?.body);
    expect(a[0]?.body).not.toBe(c[0]?.body);
  });

  it('todo tests have an empty body and no assertions', () => {
    const [t] = extractTests(`it.todo('later');`, 'x.test.ts');
    expect(t?.body).toBe('');
    expect(t?.assertions).toEqual([]);
  });
});
