import { describe, expect, it } from 'vitest';
import { run, RunError } from '../src/exec.js';

const cwd = process.cwd();

describe('run', () => {
  it('returns stdout and stderr of a successful process', async () => {
    const result = await run(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'], { cwd });
    expect(result).toEqual({ stdout: 'out', stderr: 'err' });
  });

  it('never interprets arguments through a shell', async () => {
    const result = await run(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', '$(echo pwned); `id`'], {
      cwd,
    });
    expect(result.stdout).toBe('$(echo pwned); `id`');
  });

  it('reports the exit code and output of a failing process', async () => {
    const error = await run(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(3)'], { cwd }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error).toMatchObject({ exitCode: 3, stderr: 'bad', timedOut: false, aborted: false });
  });

  it('kills and flags a process that exceeds its timeout', async () => {
    const error = await run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd, timeoutMs: 300 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RunError);
    expect(error).toMatchObject({ timedOut: true, aborted: false });
    expect((error as RunError).message).toMatch(/timed out/);
  });

  it('flags a process killed through an abort signal', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const error = await run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      cwd,
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ aborted: true, timedOut: false });
  });
});
