import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** What the gateway wrote about the last call of a model. */
export interface Outcome {
  readonly kind: 'answered' | 'program-refused' | 'login' | 'limit' | 'unknown-model' | 'failed';
  readonly provider: string;
  readonly model: string;
  readonly at: string;
  /** Code of the provider, or the word of the gateway. */
  readonly code: string;
}

/** The provider refuses the program itself: the login is not the cause, and a new one repairs nothing. */
const PROGRAM_REFUSED: readonly string[] = ['client_attestation_denied', 'TOS_VIOLATION'];
const KINDS: Readonly<Record<string, Outcome['kind']>> = {
  success: 'answered', 'auth-failed': 'login', 'reauth-required': 'login', 'rate-limited': 'limit', 'unsupported-model': 'unknown-model',
};
const LINE = /^\[gateway-host\] request (\{.*\})$/gm;
const TAIL = 256 * 1024;

function tail(file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd), bytes = Buffer.alloc(Math.min(size, TAIL));
    readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) closeSync(fd); }
}

/** Model calls in the last part of the log, the oldest first. The gateway writes no text and no secret there. */
export function readOutcomes(file: string | null): readonly Outcome[] {
  if (!file) return [];
  const found: Outcome[] = [];
  for (const [, json] of tail(file).matchAll(LINE)) {
    try {
      const { route, time, provider, model, requestedModel, outcome, upstream = {} } = JSON.parse(json!) as Record<string, unknown> & {
        upstream?: { errorCode?: unknown; errorType?: unknown; errorStatus?: unknown; reasons?: unknown } };
      if (route !== '/v1/messages') continue;
      const words = [upstream.errorCode, upstream.errorType, upstream.errorStatus, ...(Array.isArray(upstream.reasons) ? upstream.reasons : [])]
        .filter((word): word is string => typeof word === 'string');
      const refused = words.find((word) => PROGRAM_REFUSED.includes(word));
      found.push({ kind: refused ? 'program-refused' : KINDS[String(outcome)] ?? 'failed', provider: String(provider ?? ''),
        model: String(requestedModel ?? model ?? ''), at: String(time), code: refused ?? words[0] ?? String(outcome) });
    } catch { /* not a line of this form */ }
  }
  return found;
}
