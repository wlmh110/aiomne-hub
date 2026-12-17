// Structured agent errors. Ops throw `AgentError`; the connection layer turns any
// thrown value into a protocol `FleetError` carried on a failed `result` frame.
import type { ErrorCode, FleetError } from '@aiomne/protocol';

export class AgentError extends Error {
  readonly code: ErrorCode;
  readonly retriable: boolean;

  constructor(code: ErrorCode, message: string, retriable = false) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.retriable = retriable;
  }

  toFleetError(): FleetError {
    return { code: this.code, message: this.message, retriable: this.retriable };
  }
}

/** Throw an AgentError (so call sites stay expression-friendly). */
export function fail(code: ErrorCode, message: string, retriable = false): never {
  throw new AgentError(code, message, retriable);
}

/** Node errno → protocol error code. Unknown failures are INTERNAL. */
const ERRNO_CODES: Record<string, ErrorCode> = {
  ENOENT: 'NOT_FOUND',
  ENOTDIR: 'BAD_REQUEST',
  EISDIR: 'BAD_REQUEST',
  EEXIST: 'BAD_REQUEST',
  ENOTEMPTY: 'BAD_REQUEST',
  EINVAL: 'BAD_REQUEST',
  EACCES: 'MODE_DENIED',
  EPERM: 'MODE_DENIED',
  EBUSY: 'BUSY',
  ETIMEDOUT: 'TIMEOUT',
  ESRCH: 'NOT_FOUND',
  EPIPE: 'NOT_FOUND',
  ECONNRESET: 'INTERNAL',
};

export function toFleetError(e: unknown): FleetError {
  if (e instanceof AgentError) return e.toFleetError();
  const err = e as NodeJS.ErrnoException & { retriable?: boolean };
  const message = err?.message ? String(err.message) : String(e);
  if (err?.name === 'AbortError') return { code: 'TIMEOUT', message, retriable: true };
  const mapped = err?.code ? ERRNO_CODES[err.code] : undefined;
  if (mapped) return { code: mapped, message, retriable: mapped === 'TIMEOUT' || mapped === 'BUSY' };
  return { code: 'INTERNAL', message, retriable: Boolean(err?.retriable) };
}
