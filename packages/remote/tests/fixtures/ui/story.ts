import type { SxEvent, SxWatch } from '#cluster-mesh/trunk';
import type { ChatEvent } from '../../../src/ui/chat/reader.ts';

type Told = Omit<SxEvent, 's'>;
const none = 'unavailable';
/** What a real workstation says of a Claude session: it is read here, and written in the terminal. `written`: the events that were there before it began. */
const capabilities = (written: number) => ({
  kind: 'status', payload: { turnId: 'view:1', sequence: 1, data: { status: 'capabilities', metadata: {
    revision: 1, readyForInput: false, liveBoundary: 1 + written, structuredDeltas: 'installed-qualified',
    ptyBytes: none, completePermissionContext: none, literalInput: none, permissionResponse: none,
  } } },
});

/** The record of the workstation behind one event of the site. */
function recordOf({ type, streamId, sequence, data }: ChatEvent) {
  const { state, message, tool_call_id: toolCallId, args, result, ...rest } = data as any;
  const metadata = state === 'user_message' ? { messageId: message.id, text: message.content }
    : state === 'approval_required' ? { ...rest, argsDigest: 'a'.repeat(64) } : rest;
  return { kind: type, payload: { turnId: streamId, sequence, data: type === 'status' ? { status: state, metadata } : {
    ...rest, ...(toolCallId && { toolCallId }), ...(type === 'tool_call_start' && { argumentsText: args }),
    ...(result && { output: result.output, isError: result.status !== 'completed' }),
  } } };
}

/**
 * The workstation side of one conversation. It tells `events` to each reader that the site opens, from
 * the place that the site names, and never more than the site has room for.
 */
export function storyteller(events: readonly ChatEvent[], send: (record: Told) => void) {
  let reader: { readonly ch: number; readonly sid: string; next: number; sent: number; limit: number } | undefined;
  let written = 0;
  /** Goes on, also when `events` has grown. */
  const tell = () => {
    const story = [capabilities(written), ...events.map(recordOf)];
    for (; reader && reader.sent < reader.limit && reader.next < story.length; reader.sent++) {
      const { ch, sid } = reader;
      send({ v: 1, t: 'sx.event', ch, sid, producer: 'claude', cliSeq: ++reader.next, ...story[reader.next - 1] } as Told);
    }
  };
  return {
    tell,
    /** The site starts to read, or has room for more. */
    read({ ch, sid, afterCliSeq, receivedThroughSeq, sendLimitSeq }: Omit<SxWatch, 'v' | 's'>) {
      if (receivedThroughSeq === 0) {
        reader = { ch, sid, next: afterCliSeq, sent: 0, limit: 0 };
        if (!afterCliSeq) written = events.length;
      }
      if (reader?.ch === ch) reader.limit = sendLimitSeq;
      tell();
    },
  };
}
