export type RedgateErrorKind = 'usage' | 'environment';

/** An error that maps to exit code 2: bad usage or a broken environment (refs, git, runner). */
export class RedgateError extends Error {
  readonly kind: RedgateErrorKind;

  constructor(kind: RedgateErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RedgateError';
    this.kind = kind;
  }
}
