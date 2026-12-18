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

export function project(source: SourceEvent): ChatEvent | undefined {
  const { kind: eventType, payload: { turnId: streamId, sequence, data } } = source;
  const safe = output(eventType, data);
  if (safe) return { streamId, sequence, eventType, data: safe };
}
