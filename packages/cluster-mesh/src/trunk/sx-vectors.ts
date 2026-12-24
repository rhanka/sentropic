import type { SxDecision, SxEvent, SxInput, SxPermission, SxWatch } from './sx.js';

/** Independent direction counters start at zero. Synthetic frames only, no live identifiers. */
export function sxWireVectors() {
  const base = { v: 1, sid: 'session', ch: 2 } as const;
  const watch: SxWatch = { ...base, t: 'x-sx-watch', s: 0, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 };
  const input: SxInput = { ...base, t: 'sx.input', s: 1, inputId: '1-key', text: '  hé 🌐\n' };
  const permission = (decision: SxDecision, s: number): SxPermission =>
    ({ ...base, t: 'sx.permission', s, requestId: 'r' + s, argsDigest: 'a'.repeat(64), decision });
  const grant = { epoch: 7, grantExpiresAtMs: 1798137000000 };
  const appToNode = [watch, input,
    { ...permission('allow', 2), ...grant, answers: [{ options: [1] }] },
    { ...permission('deny', 3), ...grant, words: 'Use the other port' },
  ] satisfies (SxWatch | SxInput | SxPermission)[];
  const source = { ...base, t: 'sx.event', producer: 'cli' } as const;
  const qualified = 'installed-qualified';
  const nodeToApp = [
    { ...source, s: 0, cliSeq: 1, kind: 'status', payload: { turnId: 'view:1', sequence: 1, data: {
      status: 'capabilities', metadata: { revision: 1, readyForInput: true, liveBoundary: 0, ptyBytes: qualified,
        structuredDeltas: qualified, literalInput: qualified, permissionResponse: qualified,
        completePermissionContext: qualified } } } },
    { ...source, s: 1, cliSeq: 2, kind: 'status', payload: { turnId: 'a', sequence: 1, data: {
      status: 'user_message', metadata: { messageId: 'u', inputId: input.inputId, text: input.text } } } },
    { ...source, s: 2, cliSeq: 3, kind: 'content_delta', payload: { turnId: 'a', sequence: 2, data: { delta: 'é' } } },
    { ...source, s: 3, cliSeq: 4, kind: 'content_delta', payload: { turnId: 'a', sequence: 3, data: { delta: '🌐' } } },
    { ...source, s: 4, cliSeq: 5, kind: 'tool_call_start', payload: { turnId: 'a', sequence: 4,
      data: { toolCallId: 't', name: 'read', argumentsText: '{}' } } },
    { ...source, s: 5, cliSeq: 6, kind: 'tool_call_result', payload: { turnId: 'a', sequence: 5,
      data: { toolCallId: 't', output: 'ok', isError: false } } },
    { ...source, s: 6, cliSeq: 7, kind: 'done', payload: { turnId: 'a', sequence: 6, data: { finishReason: 'stop' } } },
  ] satisfies SxEvent[];
  const invalid: unknown[] = [
    { ...permission('allow', 2), answers: [{ options: [1, 1] }] },
    { ...permission('deny', 3), answers: [{ options: [0] }] },
    { ...watch, ch: 1 }, { ...watch, afterCliSeq: 1 }, { ...watch, extra: true },
    { ...input, text: 'x'.repeat(8192) },
    { ...permission('deny', 2), decision: 'allow-once' }, { ...permission('deny', 2), decision: 'allow-always' },
    { ...permission('deny', 2), argsDigest: 'A'.repeat(64) }, { ...nodeToApp[0], cliSeq: 0 },
    { ...nodeToApp[2], payload: { ...nodeToApp[2].payload, data: { delta: 'x', metadata: {} } } },
  ];
  return { appToNode, nodeToApp, invalid };
}
