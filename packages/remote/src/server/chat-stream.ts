import { encodeChatServerSseEvent } from '#chat-server';
import type { StreamHubEvent } from '@sentropic/chat-core/runtime/client/streamTypes';
import { systemClock, type BrokerClock } from '../broker/protocol.ts';
import type { ChatReader } from './chat-routes.ts';
import { byteCountedQueuingStrategy } from './stream-bridge.ts';

const encoder = new TextEncoder();
const headers = {
  'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
  'Sentropic-Chat-Protocol': '1', 'Content-Type': 'text/event-stream; charset=utf-8',
};

export function chatStream(reader: ChatReader, clock: BrokerClock = systemClock): Response {
  const { feed, authorized, approvals, request: { signal } } = reader;
  const { store } = feed;
  if (signal.aborted || !authorized() || feed.closed) return new Response(null, { status: 403, headers });
  if (!reader.cursor) return new Response(null, { status: 409, headers });
  let cursor = reader.cursor;
  let detach: (() => void) | undefined;
  let ready = false;
  let done = false;
  let waiting = false;
  let close: () => void;
  let cancelTimer: (() => void) | undefined;
  let wake: () => void;
  let heartbeat = false;
  let lastNotice: string | undefined;
  let offerRevision = 0;
  let claudeReading = 0;
  let claudeResult = 0;

  function dispose() {
    if (done) return;
    done = true;
    signal.removeEventListener('abort', close);
    cancelTimer?.();
    detach?.();
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      close = () => {
        if (done) return;
        dispose();
        controller.close();
      };
      signal.addEventListener('abort', close, { once: true });

      wake = () => {
        if (done) return;
        if (feed.closed || !authorized()) return close();
        if (!waiting) return;
        const now = clock.now();
        const point = store.lookup(cursor, now);
        const picker = point && ready && reader.claude && feed.claudeEvent(claudeReading, claudeResult);
        if (picker) {
          const reading = picker.streamId === 'view:claude';
          if (reading) claudeReading = picker.sequence;
          else claudeResult = picker.sequence;
          waiting = false;
          controller.enqueue(encoder.encode(encodeChatServerSseEvent({
            ...picker, eventType: reading ? 'session_claude' : 'claude_result',
          }, cursor)));
          return;
        }
        if (point) feed.drain(point.cliSeq);
        const next = point && store.entries(now).find(row => row.cliSeq > point.cliSeq);
        const resync = !point;
        const notice = !next && !resync && ready && feed.notice?.streamId !== lastNotice ? feed.notice : undefined;
        const offers = !next && !notice && !resync && ready && approvals && feed.offerRevision !== offerRevision;
        if (!next && !notice && !offers && !resync && ready && !heartbeat) return;
        if (notice) lastNotice = notice.streamId;
        if (offers) offerRevision = feed.offerRevision;
        const eventType: StreamHubEvent['type'] = heartbeat && ready && !resync ? 'ping' : 'stream_ready';
        const event = next ? feed.render(next, now, approvals) : offers ? feed.offers(now) : notice ?? {
          eventType, streamId: 'view:reader', sequence: 1,
          data: { resync, reason: feed.reason, hasMore: false },
        };
        cursor = next?.cursor ?? (resync ? store.head.cursor : cursor);
        const bytes = encoder.encode(encodeChatServerSseEvent(event, cursor));
        if (bytes.byteLength > 65_536) return close();
        waiting = heartbeat = false;
        if (!next) ready = true;
        controller.enqueue(bytes);
        if (resync) return close();
        cancelTimer?.();
        cancelTimer = clock.schedule(25_000, () => { heartbeat = true; wake(); });
      };
      // An invalid cursor gets a single resync on pull without evicting a live reader.
      if (store.lookup(cursor, clock.now())) {
        detach = feed.listen(() => {
          if (feed.reason === 'unsupported') heartbeat = true;
          wake();
        }, close);
      }
    },
    // One frame per downstream pull. No queued page can outlive authorization.
    pull() { waiting = true; wake(); },
    cancel: dispose,
  }, byteCountedQueuingStrategy(0));
  return new Response(body, { headers });
}
