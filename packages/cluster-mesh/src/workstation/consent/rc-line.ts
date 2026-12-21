/**
 * V14 `/h2a:rc` physical-human stdin line recognizer & V15 ANSI banner /
 * token-free session URL builder (explicitly NO QR code).
 */

export const HUMAN_RC_COMMAND = '/h2a:rc';
const MAX_LINE_BYTES = 128;

export interface HumanRcRecognizerEvent {
  readonly source: 'physical-human-stdin' | 'agent-output' | 'pty-echo' | 'remote';
  readonly data: string;
}

export interface HumanRcLineRecognizer {
  push(event: HumanRcRecognizerEvent): boolean;
  reset(): void;
}

export function createHumanRcLineRecognizer(): HumanRcLineRecognizer {
  let buffer = '';
  let poisoned = false;

  const reset = (): void => {
    buffer = '';
    poisoned = false;
  };

  return {
    push(event: HumanRcRecognizerEvent): boolean {
      // V14: only raw physical human stdin can trigger `/h2a:rc`.
      if (event.source !== 'physical-human-stdin') return false;
      for (const ch of event.data) {
        if (ch === '\x03' || ch === '\x15') {
          // Ctrl-C / Ctrl-U cancels the current line.
          reset();
          continue;
        }
        if (ch === '\x7f' || ch === '\b') {
          if (!poisoned && buffer.length > 0) buffer = buffer.slice(0, -1);
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          const matched = !poisoned && buffer.trim() === HUMAN_RC_COMMAND;
          reset();
          if (matched) return true;
          continue;
        }
        const code = ch.charCodeAt(0);
        // Escape sequences / control chars poison the line so echoed ANSI cannot match.
        if (code < 0x20 || code === 0x7f) {
          poisoned = true;
          continue;
        }
        if (buffer.length >= MAX_LINE_BYTES) {
          poisoned = true;
        } else {
          buffer += ch;
        }
      }
      return false;
    },
    reset,
  };
}

/**
 * Builds a strictly token-free HTTPS session URL (V15). Strips query strings,
 * fragments, and credentials from the base origin and validates safe `sid`.
 */
export function buildTokenFreeSessionUrl(publicOrigin: string, sid: string): string {
  const url = new URL(publicOrigin);
  if (url.protocol !== 'https:') {
    throw new TypeError('session URL origin must use https:');
  }
  if (!/^[np]-[0-9a-f]{32}$/.test(sid)) {
    throw new TypeError('session URL requires a canonical sid');
  }
  return `${url.origin}/sessions/${sid}`;
}

export interface RemoteSessionBannerInput {
  readonly publicOrigin: string;
  readonly sid: string;
  readonly sessionLabel: string;
  readonly workspaceLabel?: string;
}

/**
 * V15 ANSI banner for an actively shared session. Never embeds tokens or QR codes.
 */
export function formatRemoteSessionBanner(input: RemoteSessionBannerInput): string {
  const sessionUrl = buildTokenFreeSessionUrl(input.publicOrigin, input.sid);
  const scope = input.workspaceLabel ? ` [${input.workspaceLabel}]` : '';
  return [
    `\x1b[1m[remote-control]\x1b[0m Session shared (view and control): ${input.sessionLabel}${scope}`,
    `  Open: ${sessionUrl}`,
    `  Press any key locally to reclaim control.`,
  ].join('\n');
}
