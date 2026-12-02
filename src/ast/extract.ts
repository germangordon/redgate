import ts from 'typescript';

export interface Assertion {
  /** Printed first argument of expect(...). */
  subject: string;
  matcher: string;
  negated: boolean;
  /** Chain modifiers in order: 'soft' | 'poll' | 'resolves' | 'rejects'. */
  modifiers: string[];
  /** Printed matcher arguments. */
  args: string[];
  line: number;
}

export interface BareExpect {
  subject: string;
  line: number;
}

export interface TestModifiers {
  skip: boolean;
  only: boolean;
  todo: boolean;
}

export interface ExtractedTest {
  /** describe titles followed by the test title. */
  name: string[];
  line: number;
  modifiers: TestModifiers;
  assertions: Assertion[];
  bareExpects: BareExpect[];
  /** Printed callback (comments and formatting removed); '' when there is no callback. */
  body: string;
}

type CallKind = 'test' | 'suite';

interface Recognized {
  kind: CallKind;
  modifiers: TestModifiers;
}

const TEST_ROOTS: Record<string, Recognized> = {
  it: { kind: 'test', modifiers: { skip: false, only: false, todo: false } },
  test: { kind: 'test', modifiers: { skip: false, only: false, todo: false } },
  xit: { kind: 'test', modifiers: { skip: true, only: false, todo: false } },
  xtest: { kind: 'test', modifiers: { skip: true, only: false, todo: false } },
  fit: { kind: 'test', modifiers: { skip: false, only: true, todo: false } },
  describe: { kind: 'suite', modifiers: { skip: false, only: false, todo: false } },
  suite: { kind: 'suite', modifiers: { skip: false, only: false, todo: false } },
  xdescribe: { kind: 'suite', modifiers: { skip: true, only: false, todo: false } },
  fdescribe: { kind: 'suite', modifiers: { skip: false, only: true, todo: false } },
};

/**
 * Members that keep the call a test/suite. Anything else (each, extend, skipIf, configure, use,
 * step, hooks...) is not tracked. `serial`/`parallel`/`fail` are Playwright Test.
 */
const NEUTRAL_MEMBERS = new Set(['concurrent', 'sequential', 'fails', 'shuffle', 'serial', 'parallel', 'fail']);
const EXPECT_STATIC_MODIFIERS = new Set(['soft', 'poll']);
const CHAIN_MODIFIERS = new Set(['not', 'resolves', 'rejects']);

const printer = ts.createPrinter({ removeComments: true });

function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function recognize(callee: ts.Expression): Recognized | undefined {
  const members: string[] = [];
  let current: ts.Expression = callee;
  while (ts.isPropertyAccessExpression(current)) {
    members.unshift(current.name.text);
    current = current.expression;
  }
  if (!ts.isIdentifier(current)) return undefined;
  const root = TEST_ROOTS[current.text];
  if (!root) return undefined;
  const modifiers = { ...root.modifiers };
  let kind = root.kind;
  for (const member of members) {
    // Playwright Test: test.describe(...) is a suite; test.fixme(...) is a skipped test/suite.
    if (member === 'describe' && current.text === 'test') kind = 'suite';
    else if (member === 'skip' || member === 'fixme') modifiers.skip = true;
    else if (member === 'only') modifiers.only = true;
    else if (member === 'todo') modifiers.todo = true;
    else if (!NEUTRAL_MEMBERS.has(member)) return undefined;
  }
  return { kind, modifiers };
}

function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function isStringLike(node: ts.Node | undefined): boolean {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

/**
 * Playwright Test annotation that always skips: `test.skip()`, `test.fixme()`,
 * `test.skip(true, ...)`. Conditional forms (`test.skip(browserName === 'webkit')`) are runtime
 * decisions and are not treated as skips.
 */
function isUnconditionalSkip(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== 'test' ||
    (callee.name.text !== 'skip' && callee.name.text !== 'fixme')
  ) {
    return false;
  }
  const [first] = node.arguments;
  return first === undefined || first.kind === ts.SyntaxKind.TrueKeyword;
}

/** True when a direct statement of the scope (file or suite body) is an unconditional skip. */
function scopeSkips(scope: ts.Node): boolean {
  const statements = ts.isSourceFile(scope) || ts.isBlock(scope) ? scope.statements : undefined;
  if (!statements) return false;
  return statements.some((s) => {
    if (!ts.isExpressionStatement(s)) return false;
    const expr = ts.isAwaitExpression(s.expression) ? s.expression.expression : s.expression;
    return isUnconditionalSkip(expr);
  });
}

/** True when the test body calls an unconditional skip anywhere. */
function bodySkips(body: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isUnconditionalSkip(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

export function extractTests(source: string, fileName: string): ExtractedTest[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const print = (node: ts.Node): string => printer.printNode(ts.EmitHint.Unspecified, node, sf);
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const titleOf = (node: ts.Expression | undefined): string | undefined => {
    if (!node) return undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    // describe(Foo.name): at runtime this is the class/function name, which is what vitest reports.
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.name.text === 'name') {
      return node.expression.text;
    }
    return print(node);
  };

  const collectAssertions = (root: ts.Node): { assertions: Assertion[]; bareExpects: BareExpect[] } => {
    const assertions: Assertion[] = [];
    const bareExpects: BareExpect[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const staticModifiers = expectCallModifiers(node.expression);
        if (staticModifiers) {
          analyzeChain(node, staticModifiers);
        }
      }
      ts.forEachChild(node, visit);
    };

    const analyzeChain = (expectCall: ts.CallExpression, staticModifiers: string[]): void => {
      const subjectNode = expectCall.arguments[0];
      const subject = subjectNode ? print(subjectNode) : '';
      const members: string[] = [];
      let current: ts.Node = expectCall;
      while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) {
        members.push(current.parent.name.text);
        current = current.parent;
      }
      const parent = current.parent;
      const isCalled = members.length > 0 && ts.isCallExpression(parent) && parent.expression === current;
      const matcher = members[members.length - 1];
      if (!isCalled || matcher === undefined || CHAIN_MODIFIERS.has(matcher)) {
        bareExpects.push({ subject, line: lineOf(expectCall) });
        return;
      }
      const chain = members.slice(0, -1);
      assertions.push({
        subject,
        matcher,
        negated: chain.includes('not'),
        modifiers: [...staticModifiers, ...chain.filter((m) => m !== 'not')],
        args: (parent as ts.CallExpression).arguments.map(print),
        line: lineOf(expectCall),
      });
    };

    visit(root);
    return { assertions, bareExpects };
  };

  const tests: ExtractedTest[] = [];

  const walk = (node: ts.Node, titles: string[], inherited: TestModifiers): void => {
    if (ts.isCallExpression(node)) {
      const recognized = recognize(node.expression);
      if (recognized) {
        const title = titleOf(node.arguments[0]);
        const callback = node.arguments.slice(1).find(isFunctionLike);
        // Without a callback only a literal title defines a test (it.todo('x')); otherwise this is
        // an annotation call such as test.skip(condition, 'reason').
        if (title !== undefined && (callback !== undefined || isStringLike(node.arguments[0]))) {
          const modifiers: TestModifiers = {
            skip: inherited.skip || recognized.modifiers.skip || (callback !== undefined && bodySkips(callback.body)),
            only: inherited.only || recognized.modifiers.only,
            todo: inherited.todo || recognized.modifiers.todo,
          };
          const name = [...titles, title];
          if (recognized.kind === 'suite') {
            if (callback) walk(callback.body, name, { ...modifiers, skip: modifiers.skip || scopeSkips(callback.body) });
            return;
          }
          const { assertions, bareExpects } = callback
            ? collectAssertions(callback.body)
            : { assertions: [], bareExpects: [] };
          tests.push({
            name,
            line: lineOf(node),
            modifiers,
            assertions,
            bareExpects,
            body: callback ? fingerprint(callback, sf) : '',
          });
          return;
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, titles, inherited));
  };

  walk(sf, [], { skip: scopeSkips(sf), only: false, todo: false });
  return tests;
}

/**
 * Formatting-independent fingerprint of a node: its leaf tokens (comments and whitespace are
 * trivia and never appear), string literals normalized to one quote style, semicolons and
 * trailing commas dropped. Tokens are separated by a single space.
 */
function fingerprint(node: ts.Node, sf: ts.SourceFile): string {
  const tokens: string[] = [];
  const visit = (current: ts.Node): void => {
    const children = current.getChildren(sf);
    if (children.length === 0) {
      if (current.kind === ts.SyntaxKind.SemicolonToken) return;
      if (current.kind === ts.SyntaxKind.CommaToken && isTrailing(current, sf)) return;
      if (current.kind === ts.SyntaxKind.SyntaxList) return;
      if (ts.isStringLiteral(current)) {
        tokens.push(JSON.stringify(current.text));
        return;
      }
      tokens.push(current.getText(sf));
      return;
    }
    for (const child of children) visit(child);
  };
  visit(node);
  return tokens.join(' ');
}

function isTrailing(comma: ts.Node, sf: ts.SourceFile): boolean {
  const siblings = comma.parent.getChildren(sf);
  return siblings[siblings.length - 1] === comma;
}

/** Returns the static modifiers when `callee` is `expect`, `expect.soft` or `expect.poll`. */
function expectCallModifiers(callee: ts.Expression): string[] | undefined {
  if (ts.isIdentifier(callee) && callee.text === 'expect') return [];
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'expect' &&
    EXPECT_STATIC_MODIFIERS.has(callee.name.text)
  ) {
    return [callee.name.text];
  }
  return undefined;
}
