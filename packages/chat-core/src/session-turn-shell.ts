import type { SessionTurnPorts, SessionTurnShellResult } from './session-turn.js';

export interface SessionTurnCall {
  id: string;
  command: string;
  timeoutMs: number;
}

export interface SessionTurnLimits {
  deadlineAt: number;
  shellTimeoutMs: number;
  maxOutputBytes: number;
  /** Injectable clock; the host passes a fake in tests so the deadline never depends on wall time. */
  now?: () => number;
}

export type SessionTurnToolResult = SessionTurnShellResult & { call: SessionTurnCall };

function clip(text: string, maxBytes: number) {
  const buffer = new Uint8Array(Math.min(maxBytes, text.length * 3));
  const { read, written } = new TextEncoder().encodeInto(text, buffer);
  return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, written)),
    written, truncated: read < text.length };
}

export async function executeSessionTurnShell(
  call: SessionTurnCall, shell: SessionTurnPorts['shell'], limits: SessionTurnLimits, signal: AbortSignal,
): Promise<SessionTurnToolResult> {
  signal.throwIfAborted();
  const timeoutMs = Math.floor(Math.min(call.timeoutMs, limits.shellTimeoutMs, limits.deadlineAt - (limits.now ?? Date.now)()));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new DOMException('Shell time limit reached', 'TimeoutError');
  const result = await shell.execute(call.command, timeoutMs, signal);
  signal.throwIfAborted();
  const stdout = clip(result.stdout, limits.maxOutputBytes);
  const stderr = clip(result.stderr, limits.maxOutputBytes - stdout.written);
  return { call, stdout: stdout.text, stderr: stderr.text, exitCode: result.exitCode,
    truncated: result.truncated || stdout.truncated || stderr.truncated };
}
