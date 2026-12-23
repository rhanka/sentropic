/**
 * D5-hardened physical-human "view and control" consent prompt engine.
 *
 * Security invariants (REVIEW-opus55 D5):
 * 1. Flush any pending type-ahead bytes BEFORE writing the prompt.
 * 2. Bare Enter, empty input, `y`/`Y`/`yes`, EOF, timeout, or any mismatch = DENY.
 * 3. Approve ONLY when the human types the exact displayed confirmation code.
 *
 * Pure and browser-safe: POSIX `/dev/tty` I/O lives in `tty-posix.ts`.
 */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_CODE_LENGTH = 6;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface ConsentTtyPort {
  flushTypeAhead(): Promise<void> | void;
  write(text: string): Promise<void> | void;
  readLine(timeoutMs: number): Promise<string | null>;
  close?(): Promise<void> | void;
}

export interface ConsentPromptRequest {
  readonly sessionLabel: string;
  /** What the person agrees to, when it is not view and control of the terminal. */
  readonly statement?: string;
  readonly source: 'mcp-rc-request' | 'human-rc-line';
  readonly workspaceLabel?: string;
  readonly confirmationCode?: string;
  readonly timeoutMs?: number;
}

export type ConsentPromptOutcome =
  | { readonly approved: true; readonly scope: 'view-and-control'; readonly confirmationCode: string }
  | {
      readonly approved: false;
      readonly reason: 'empty-or-enter' | 'code-mismatch' | 'eof' | 'timeout' | 'type-ahead-flush-failed';
      readonly confirmationCode: string;
    };

export function generateConsentConfirmationCode(
  length = DEFAULT_CODE_LENGTH,
  randomBytesFn?: (size: number) => Uint8Array,
): string {
  const bytes = randomBytesFn
    ? randomBytesFn(length)
    : globalThis.crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return out;
}

export function formatConsentPromptText(request: ConsentPromptRequest, code: string): string {
  const scope = 'VIEW AND CONTROL';
  const target = request.workspaceLabel
    ? `${request.sessionLabel} (workspace: ${request.workspaceLabel})`
    : request.sessionLabel;
  return [
    '',
    ...(request.statement !== undefined
      ? [`[remote-control] Session: ${target}`, request.statement]
      : [`[remote-control] Grant ${scope} for session: ${target}`]),
    `  Source: ${request.source}`,
    `  Press Enter (or anything else) to DENY.`,
    `  To APPROVE, type the displayed code exactly: ${code}`,
    '> ',
  ].join('\n');
}

export function evaluateConsentReply(expectedCode: string, reply: string | null): ConsentPromptOutcome {
  if (reply === null) {
    return { approved: false, reason: 'eof', confirmationCode: expectedCode };
  }
  const normalized = reply.replace(/\r?\n$/, '').trim().toUpperCase();
  if (normalized.length === 0) {
    return { approved: false, reason: 'empty-or-enter', confirmationCode: expectedCode };
  }
  if (normalized.length !== expectedCode.length) {
    return { approved: false, reason: 'code-mismatch', confirmationCode: expectedCode };
  }
  // Constant-time character compare.
  let diff = 0;
  for (let i = 0; i < expectedCode.length; i += 1) {
    diff |= normalized.charCodeAt(i) ^ expectedCode.charCodeAt(i);
  }
  if (diff !== 0) {
    return { approved: false, reason: 'code-mismatch', confirmationCode: expectedCode };
  }
  return { approved: true, scope: 'view-and-control', confirmationCode: expectedCode };
}

export async function runConsentPrompt(
  tty: ConsentTtyPort,
  request: ConsentPromptRequest,
): Promise<ConsentPromptOutcome> {
  const code = (request.confirmationCode ?? generateConsentConfirmationCode()).trim().toUpperCase();
  if (!code || code.length < 4) {
    throw new RangeError('consent confirmation code must be at least 4 characters');
  }
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    await tty.flushTypeAhead();
    await tty.write(formatConsentPromptText(request, code));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = await Promise.race<string | null | '__TIMEOUT__'>([
      tty.readLine(timeoutMs),
      new Promise<'__TIMEOUT__'>((resolve) => {
        timer = setTimeout(() => resolve('__TIMEOUT__'), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (reply === '__TIMEOUT__') {
      return { approved: false, reason: 'timeout', confirmationCode: code };
    }
    return evaluateConsentReply(code, reply);
  } catch {
    return { approved: false, reason: 'type-ahead-flush-failed', confirmationCode: code };
  } finally {
    await tty.close?.();
  }
}
