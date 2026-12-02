import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, REDGATE_ROOT, type TestRepo } from './helpers/repo.js';

const execFileAsync = promisify(execFile);
const CLI = join(REDGATE_ROOT, 'dist', 'cli.js');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function redgate(cwd: string, ...args: string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}


let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
  await repo.write('.gitignore', 'node_modules\n');
  await repo.write('package.json', '{ "name": "fixture", "private": true, "type": "module", "devDependencies": { "vitest": "*" } }\n');
  await repo.linkNodeModules();
});

afterEach(async () => {
  await repo.cleanup();
});

const TEST_V1 = "import { expect, test } from 'vitest';\nimport { sum } from '../src/sum.js';\ntest('adds', () => {\n  expect(sum(2, 3)).toBe(5);\n});\n";

describe('redgate CLI', () => {
  it('--help prints usage and exits 0', async () => {
    const result = await redgate(repo.dir, '--help');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('redgate check --base <ref> --head <ref> [--json]');
    expect(result.stdout).toContain('Exit codes');
  });

  it('check --help also prints usage', async () => {
    const result = await redgate(repo.dir, 'check', '--help');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Usage');
  });

  it('--version prints the package version and exits 0', async () => {
    const pkg = JSON.parse(await readFile(join(REDGATE_ROOT, 'package.json'), 'utf8')) as { version: string };
    const result = await redgate(repo.dir, '--version');
    expect(result).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: '' });
  });

  it.each([
    [[], /missing command/],
    [['audit'], /unknown command "audit"/],
    [['check', '--bogus'], /--bogus/],
    [['check', '--base'], /--base/],
    [['check', 'extra'], /unexpected argument "extra"/],
  ])('usage error %j exits 2', async (args, message) => {
    const result = await redgate(repo.dir, ...args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(message);
  });

  it('exits 0 with an OK text report for an honest PR', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a - b;\n');
    const base = await repo.commit('buggy');
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', TEST_V1);
    const head = await repo.commit('fix');

    const result = await redgate(repo.dir, 'check', '--base', base, '--head', head);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('findings: none');
    expect(result.stdout).toContain('test/sum.test.js  adds  base: failed  head: passed');
    expect(result.stdout.trimEnd().endsWith('OK: 0 errors, 0 warnings')).toBe(true);
  });

  it('exits 1 and prints stable JSON for a weakened assertion', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', TEST_V1);
    const base = await repo.commit('base');
    await repo.write('test/sum.test.js', TEST_V1.replace('toBe(5)', 'toBeDefined()'));
    const head = await repo.commit('weaken');

    const first = await redgate(repo.dir, 'check', '--base', base, '--head', head, '--json');
    const second = await redgate(repo.dir, 'check', '--json', '--head', head, '--base', base);

    expect(first.code).toBe(1);
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout.endsWith('}\n')).toBe(true);
    expect(first.stdout).not.toContain(repo.dir);
    const report = JSON.parse(first.stdout) as { ok: boolean; findings: Array<{ rule: string }> };
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.rule)).toContain('assertion-weakened');
  });

  it('defaults to HEAD~1..HEAD and works from a subdirectory', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    await repo.commit('one');
    await repo.write('src/a.js', 'export const a = 2;\n');
    await repo.commit('two');

    const result = await redgate(join(repo.dir, 'src'), 'check', '--json');

    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as { base: { ref: string }; head: { ref: string } };
    expect(report.base.ref).toBe('HEAD~1');
    expect(report.head.ref).toBe('HEAD');
  });

  it('exits 2 with a descriptive message for an unknown ref', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    await repo.commit('one');

    const result = await redgate(repo.dir, 'check', '--base', 'nope', '--head', 'HEAD');

    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/cannot resolve base ref "nope"/);
  });

  it('exits 2 outside a git repository', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'redgate-nogit-')));
    try {
      const result = await redgate(dir, 'check');
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/not a git repository/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('redgate CLI: signals', () => {
  it('on SIGINT aborts, exits 2 and leaves no worktree behind', async () => {
    await repo.write('src/a.js', 'export const a = 1;\n');
    const base = await repo.commit('base');
    await repo.write(
      'test/slow.test.js',
      "import { test } from 'vitest';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 30000)); }, 60000);\n",
    );
    const head = await repo.commit('slow');

    const child = spawn(process.execPath, [CLI, 'check', '--base', base, '--head', head], {
      cwd: repo.dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));

    // Wait until both worktrees exist, then give vitest a moment to start.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const count = (await repo.git('worktree', 'list', '--porcelain')).match(/^worktree /gm)?.length ?? 0;
      if (count >= 3) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 1000));
    child.kill('SIGINT');

    expect(await exited).toBe(2);
    expect(stderr).toMatch(/aborted/);
    expect((await repo.git('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
    const leftovers = (await readdir(tmpdir())).filter((n) => n.startsWith(`redgate-wt-${String(child.pid)}-`));
    expect(leftovers).toEqual([]);
  });
});

describe('redgate CLI: no supported runner', () => {
  beforeEach(async () => {
    await repo.write('package.json', '{ "name": "fixture", "private": true, "type": "module" }\n');
  });

  it('still prints the AST findings and exits by severity', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', TEST_V1);
    const base = await repo.commit('base');
    await repo.write('test/sum.test.js', TEST_V1.replace('toBe(5)', 'toBeDefined()'));
    const head = await repo.commit('weaken');

    const result = await redgate(repo.dir, 'check', '--base', base, '--head', head);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('assertion-weakened');
    expect(result.stdout).toContain('red-before-green: skipped (no supported test runner found in package.json');
    expect(result.stdout.trimEnd().endsWith('FAIL: 1 error, 1 warning')).toBe(true);
  });

  it('exits 0 when the only problem is that tests could not be executed', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    const base = await repo.commit('base');
    await repo.write('test/sum.test.js', TEST_V1);
    const head = await repo.commit('new test');

    const result = await redgate(repo.dir, 'check', '--base', base, '--head', head, '--json');

    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as { findings: Array<{ rule: string; severity: string }> };
    expect(report.findings).toEqual([expect.objectContaining({ rule: 'red-before-green-skipped', severity: 'warning' })]);
  });
});

describe('redgate CLI: Redgate-Allow', () => {
  it('an acknowledged test removal does not fail the check', async () => {
    await repo.write('src/sum.js', 'export const sum = (a, b) => a + b;\n');
    await repo.write('test/sum.test.js', TEST_V1);
    const base = await repo.commit('base');
    await repo.remove('test/sum.test.js');
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'remove sum test\n\nRedgate-Allow: test-removed test/sum.test.js :: adds');
    const head = (await repo.git('rev-parse', 'HEAD')).trim();

    const result = await redgate(repo.dir, 'check', '--base', base, '--head', head);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('warning  test-removed  test/sum.test.js:3  adds');
    expect(result.stdout).toContain('test removed (acknowledged with Redgate-Allow)');
  });
});
