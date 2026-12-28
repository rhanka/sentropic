import type { Position } from './cursor.ts';

export type Fields = Record<string, unknown>;
export interface ChatEvent extends Position {
  eventType: string;
  data: Fields;
}

// R1 has already decoded and validated the closed mesh profile. Never pass
// through provider payloads, hop/channel metadata or an unknown event kind.
export interface SourceEvent {
  sid: string;
  producer: string;
  cliSeq: number;
  kind: string;
  payload: { turnId: string; sequence: number; data: Fields };
}

function preview(data: Fields): Fields {
  return data.truncated === true ? { truncated: true, originalBytes: data.originalBytes } : {};
}

function output(kind: string, data: Fields): Fields | undefined {
  const { delta, name, argumentsText, toolCallId: tool_call_id, output, isError } = data;
  switch (kind) {
    case 'content_delta': return { delta, ...preview(data) };
    case 'tool_call_start': return { tool_call_id, name, args: argumentsText, ...preview(data) };
    case 'tool_call_delta': return { tool_call_id, delta, ...preview(data) };
    case 'tool_call_result':
      if (typeof output !== 'string' || typeof isError !== 'boolean' || typeof tool_call_id !== 'string') return;
      return { tool_call_id, result: { status: isError ? 'failed' : 'completed', output }, ...preview(data) };
    case 'error':
      if (data.code === 'failed' || data.code === 'refused' || data.code === 'unavailable') return { code: data.code };
      return;
    case 'done': return { finishReason: data.finishReason };
  }
}

export function project(source: SourceEvent, now = Date.now()): ChatEvent | undefined {
  const { kind: eventType, payload: { turnId: streamId, sequence, data } } = source;
  const safe = eventType === 'status' ? status(source, now) : output(eventType, data);
  if (safe) return { streamId, sequence, eventType, data: safe };
}

function status(source: SourceEvent, now: number): Fields | undefined {
  const { status: state, metadata } = source.payload.data;
  if (!metadata || typeof metadata !== 'object') return;
  const m = metadata as Fields;
  const { displayId, reason, inputId, liveBoundary } = m;
  switch (state) {
    case 'started': return { state };
    case 'capabilities': {
      const { revision, readyForInput, ptyBytes, structuredDeltas, completePermissionContext,
        literalInput, permissionResponse } = m;
      return { state, revision, readyForInput, liveBoundary, reason, ptyBytes, structuredDeltas,
        completePermissionContext, literalInput, permissionResponse };
    }
    case 'gap': return { state, reason, liveBoundary };
    case 'delivery': return { state, disposition: m.disposition, reason, ...(inputId ? { inputId } : {}) };
    case 'user_message': {
      const message = { id: m.messageId, sessionId: source.sid, role: 'user', content: m.text,
        sequence: source.payload.sequence, createdAt: new Date(now).toISOString() };
      return { state, message, ...(inputId ? { inputId } : {}), ...preview(m) };
    }
    case 'approval_required': {
      // Only an exact, eligible request carries a request ID (spec 7.6). Every other card stays on
      // the workstation with a public reason. The native ID never leaves: a reader receives an
      // opaque handle of its own view, on a separate live pending lookup.
      const { toolCallId, toolName, argsDigest, scope, expiresAt, detail, target } = m;
      return { state, displayId, toolCallId, toolName, argsDigest, scope, expiresAt, detail, target,
        ...(typeof m.requestId === 'string' ? {} : { reason: 'choices-unavailable' }) };
    }
    case 'approval_resolved': return { state, displayId, outcome: m.outcome };
  }
}
