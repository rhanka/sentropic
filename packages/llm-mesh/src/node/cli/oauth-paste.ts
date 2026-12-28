// @sentropic/llm-mesh/node/cli/oauth-paste.ts
//
// Bounded reader and strict parser for the pasted OAuth callback used by
// `enroll --provider cloud-code --oauth-paste`. Accepts one line: a full
// callback URL, a bare query string, or `code#state`. The pasted line is
// a credential input: it is never echoed in errors or logs.

import { stdin as defaultStdin, type ProcessReadStream } from 'node:process';
import { AgyTokenReadError } from './credential-schema.js';

export const OAUTH_PASTE_TIMEOUT_MS = 5 * 60_000;
const MAX_PASTE_BYTES = 8192;
const MAX_CODE_CHARS = 2048;
const MAX_STATE_CHARS = 512;

export interface PastedOAuthCallback {
  code: string;
  state: string;
}

const cleanPart = (value: string | null, maxChars: number): string | null => {
  if (typeof value !== 'string' || /[\0-\x1f\x7f]/.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars || /\s/.test(trimmed)) return null;
  return trimmed;
};

export const parsePastedOAuthCallback = (line: string): PastedOAuthCallback => {
  const trimmed = line.trim();
  if (!trimmed) throw new AgyTokenReadError('pasted OAuth callback is empty');
  let code: string | null = null;
  let state: string | null = null;
  if (trimmed.includes('://')) {
    let url: URL;
    try { url = new URL(trimmed); } catch {
      throw new AgyTokenReadError('pasted OAuth callback is not a valid callback URL');
    }
    code = url.searchParams.get('code');
    state = url.searchParams.get('state');
  } else if (trimmed.includes('#')) {
    const parts = trimmed.split('#');
    if (parts.length !== 2) throw new AgyTokenReadError('pasted OAuth callback is not a valid code#state pair');
    code = parts[0] as string;
    state = parts[1] as string;
  } else if (trimmed.startsWith('?') || trimmed.includes('=')) {
    const params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
    code = params.get('code');
    state = params.get('state');
  } else {
    throw new AgyTokenReadError('pasted OAuth callback must be a callback URL or code#state');
  }
  const cleanCode = cleanPart(code, MAX_CODE_CHARS);
  const cleanState = cleanPart(state, MAX_STATE_CHARS);
  if (!cleanCode || !cleanState) {
    throw new AgyTokenReadError('pasted OAuth callback is missing a valid code or state');
  }
  return { code: cleanCode, state: cleanState };
};

export const readPastedOAuthCallback = async (
  stream: ProcessReadStream = defaultStdin,
  timeoutMs: number = OAUTH_PASTE_TIMEOUT_MS,
  pairOnly = false,
): Promise<PastedOAuthCallback> => {
  if (stream.isTTY && !pairOnly) {
    throw new AgyTokenReadError('refusing to read OAuth callback from interactive TTY; pipe it on stdin (e.g. kubectl exec -i without -t)');
  }
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : OAUTH_PASTE_TIMEOUT_MS;
  const readLine = async (): Promise<string> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > MAX_PASTE_BYTES) throw new AgyTokenReadError('pasted OAuth callback exceeds maximum allowed size');
      const newline = buf.indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(buf.subarray(0, newline));
        break;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const line = stream.isTTY ? await readMaskedPair(stream, deadlineMs) : await Promise.race([
      readLine(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { (stream as unknown as { destroy?: () => void }).destroy?.(); } catch { /* gone */ }
          reject(new AgyTokenReadError('timed out waiting for pasted OAuth callback'));
        }, deadlineMs);
      }),
    ]);
    if (pairOnly && (!/^[^\s#]+#[a-zA-Z0-9_-]+$/.test(line.trim()) || line.includes('://'))) {
      throw new AgyTokenReadError('expected a single code#state pair');
    }
    return parsePastedOAuthCallback(line);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

interface Terminal extends ProcessReadStream {
  isRaw?: boolean;
  setRawMode(on: boolean): void;
  on(event: 'data' | 'end' | 'error', listener: (data: Buffer) => void): void;
  off(event: 'data' | 'end' | 'error', listener: (data: Buffer) => void): void;
  pause(): void;
}

async function readMaskedPair(stream: ProcessReadStream, deadlineMs: number): Promise<string> {
  const tty = stream as Terminal;
  const wasRaw = Boolean(tty.isRaw);
  if (!tty.setRawMode) throw new AgyTokenReadError('cannot disable terminal echo');
  return new Promise((resolve, reject) => {
    const pasteStart = '\x1b[200~';
    const pasteEnd = '\x1b[201~';
    let value = '';
    const fail = () => finish(false);
    const data = (chunk: Buffer | string) => {
      for (const byte of typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk) {
        if (byte === 10 || byte === 13) {
          if (!value.trimStart().startsWith(pasteStart) || value.trimEnd().endsWith(pasteEnd)) return finish(true);
        }
        if (byte === 8 || byte === 127) { value = value.slice(0, -1); continue; }
        if ((byte < 32 && ![9, 10, 13, 27].includes(byte)) || byte > 126 || value.length >= MAX_PASTE_BYTES) return fail();
        value += String.fromCharCode(byte);
      }
    };
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      tty.off('data', data);
      tty.off('end', fail);
      tty.off('error', fail);
      tty.pause();
      try { tty.setRawMode(wasRaw); } catch { ok = false; }
      // Accept only a single, complete bracketed paste. Reject any other escape sequences.
      const line = value.trim();
      const pair = line.startsWith(pasteStart) && line.endsWith(pasteEnd)
        ? line.slice(pasteStart.length, -pasteEnd.length).trim() : line;
      if (ok && !pair.includes('\x1b')) resolve(pair);
      else reject(new AgyTokenReadError('cancelled or invalid authorization code'));
    };
    tty.setRawMode(true);
    const timer = setTimeout(fail, deadlineMs);
    tty.on('end', fail);
    tty.on('error', fail);
    tty.on('data', data);
  });
}
