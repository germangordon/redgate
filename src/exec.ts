import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RunOptions {
  cwd: string;
  /** Milliseconds before the child is killed. */
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface RunBufferResult {
  stdout: Buffer;
  stderr: Buffer;
}

/** Failure of a child process, carrying exit code and captured output. */
export class RunError extends Error {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;

  constructor(init: {
    command: string;
    args: readonly string[];
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
    cause: unknown;
  }) {
    const reason = init.aborted
      ? 'was aborted'
      : init.timedOut
        ? 'timed out'
        : `exited with code ${String(init.exitCode)}`;
    const detail = init.stderr.trim() || init.stdout.trim();
    super(`${init.command} ${reason}${detail ? `: ${detail}` : ''}`, { cause: init.cause });
    this.name = 'RunError';
    this.command = init.command;
    this.args = init.args;
    this.exitCode = init.exitCode;
    this.stdout = init.stdout;
    this.stderr = init.stderr;
    this.timedOut = init.timedOut;
    this.aborted = init.aborted;
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 256 * 1024 * 1024;

interface ExecFailure {
  code?: number | string | null;
  killed?: boolean;
  signal?: string | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  name?: string;
}

function toText(value: string | Buffer | undefined): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : value.toString('utf8');
}

function toRunError(command: string, args: readonly string[], error: unknown, signal?: AbortSignal): RunError {
  const failure = (typeof error === 'object' && error !== null ? error : {}) as ExecFailure;
  const aborted = signal?.aborted === true || failure.name === 'AbortError';
  return new RunError({
    command,
    args,
    exitCode: typeof failure.code === 'number' ? failure.code : null,
    stdout: toText(failure.stdout),
    stderr: toText(failure.stderr) || (error instanceof Error && typeof failure.code === 'string' ? error.message : ''),
    // `killed` is only set when Node itself killed the child: on timeout or when maxBuffer overflowed.
    // The child may trap SIGTERM and exit with a code, so `signal` is not reliable here.
    timedOut: !aborted && failure.killed === true && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    aborted,
    cause: error,
  });
}

function execOptions(options: RunOptions) {
  return {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    env: options.env ?? process.env,
    signal: options.signal,
    windowsHide: true,
  };
}

/**
 * The single way redgate spawns processes: execFile with an argv array.
 * Never uses a shell, so arguments are never interpreted.
 */
export async function run(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      ...execOptions(options),
      encoding: 'utf8',
    });
    return { stdout, stderr };
  } catch (error) {
    throw toRunError(command, args, error, options.signal);
  }
}

/** Same as run() but returns raw bytes (used for blob hashing). */
export async function runBuffer(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunBufferResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      ...execOptions(options),
      encoding: 'buffer',
    });
    return { stdout, stderr };
  } catch (error) {
    throw toRunError(command, args, error, options.signal);
  }
}
