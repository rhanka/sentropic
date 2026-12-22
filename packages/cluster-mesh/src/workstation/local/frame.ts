/** One JSON object per line, one call per connection, 512 KiB at most. */
export interface LocalCallV1 {
  readonly schemaVersion: 'sentropic.local-call/v1';
  readonly operation: string;   // on memory.sock: 'hook' or 'status'
  readonly token?: string;      // beside the message, never logged
  readonly message?: unknown;   // HookMessageV1 for 'hook'
}
export type LocalReplyV1 =
  | { readonly schemaVersion: 'sentropic.local-reply/v1'; readonly ok: true; readonly result: unknown }
  | { readonly schemaVersion: 'sentropic.local-reply/v1'; readonly ok: false; readonly code: string };

export const LOCAL_FRAME_MAX_BYTES = 512 * 1024;

export type LocalFrameCode = 'local-frame-too-large' | 'local-frame-invalid';

/** Carries a stable code only: a frame may hold a token, so no part of it is ever quoted. */
export class LocalFrameError extends Error {
  constructor(readonly code: LocalFrameCode) {
    super(code);
    this.name = 'LocalFrameError';
  }
}

const NEWLINE = 0x0a;
const OPERATION = /^[a-z][a-z0-9-]{0,63}$/;
const CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

/** True for a stable reason code, the only text a refusal may carry. */
export function isLocalCode(value: unknown): value is string {
  return typeof value === 'string' && CODE.test(value);
}

/** Collects one line. The size is checked on raw bytes, before any decoding or parsing. */
export class LocalFrameReader {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  /** Returns the line once complete, without its newline. */
  push(chunk: Buffer): Buffer | undefined {
    const end = chunk.indexOf(NEWLINE);
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    if (this.size + part.length > LOCAL_FRAME_MAX_BYTES) throw new LocalFrameError('local-frame-too-large');
    this.size += part.length;
    this.chunks.push(part);
    if (end === -1) return undefined;
    if (end !== chunk.length - 1) throw new LocalFrameError('local-frame-invalid');
    return Buffer.concat(this.chunks);
  }
}

function encode(value: LocalCallV1 | LocalReplyV1): Buffer {
  // JSON escapes a newline inside a string, so the only raw one ends the frame.
  const line = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  if (line.length - 1 > LOCAL_FRAME_MAX_BYTES) throw new LocalFrameError('local-frame-too-large');
  return line;
}

function decode(line: Buffer, allowed: readonly string[]): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
  } catch {
    throw new LocalFrameError('local-frame-invalid');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some((key) => !allowed.includes(key))) throw new LocalFrameError('local-frame-invalid');
  return value as Record<string, unknown>;
}

export function encodeLocalCall(call: Omit<LocalCallV1, 'schemaVersion'>): Buffer {
  return encode({
    schemaVersion: 'sentropic.local-call/v1',
    operation: call.operation,
    ...(call.token === undefined ? {} : { token: call.token }),
    ...(call.message === undefined ? {} : { message: call.message }),
  });
}

export function decodeLocalCall(line: Buffer): LocalCallV1 {
  const { schemaVersion, operation, token, message } = decode(line, ['schemaVersion', 'operation', 'token', 'message']);
  if (schemaVersion !== 'sentropic.local-call/v1' || typeof operation !== 'string' || !OPERATION.test(operation)
    || (token !== undefined && typeof token !== 'string')) throw new LocalFrameError('local-frame-invalid');
  return {
    schemaVersion, operation,
    ...(token === undefined ? {} : { token }),
    ...(message === undefined ? {} : { message }),
  };
}

export function encodeLocalResult(result: unknown): Buffer {
  return encode({ schemaVersion: 'sentropic.local-reply/v1', ok: true, result: result ?? null });
}

export function encodeLocalRefusal(code: string): Buffer {
  return encode({ schemaVersion: 'sentropic.local-reply/v1', ok: false, code });
}

export function decodeLocalReply(line: Buffer): LocalReplyV1 {
  const { schemaVersion, ok, result, code } = decode(line, ['schemaVersion', 'ok', 'result', 'code']);
  if (schemaVersion === 'sentropic.local-reply/v1') {
    if (ok === true && result !== undefined && code === undefined) return { schemaVersion, ok, result };
    if (ok === false && isLocalCode(code) && result === undefined) return { schemaVersion, ok, code };
  }
  throw new LocalFrameError('local-frame-invalid');
}
