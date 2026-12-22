import type { BrokerClock } from '../broker/protocol.ts';
import type { ChatOutcome } from '../broker/broker.ts';
import type { ChatFeed } from './feed.ts';
import type { Dispatch } from './commands.ts';
import type { CommandStore, Receipt, Reservation } from './reservations.ts';

type Result = Exclude<Receipt['disposition'], 'pending'>;
type Correlation = { inputId: string } | { approvalId: string };

// Do not retain the POST, prompt, permission detail or digest in timer callbacks.
function track(clock: BrokerClock, store: CommandStore, feed: ChatFeed, row: Reservation,
  id: Correlation, requestId: string | undefined, audit: ChatOutcome) {
  let audited = false;
  const settle = (disposition: Result, reason?: string) => {
    cancel();
    const receipt = { ...id, disposition, ...(reason ? { reason } : {}) };
    store.complete(row, { status: 200, receipt });
    if (!audited) {
      audited = true;
      audit(disposition, reason);
    }
    // An unknown operation blocks another write until a matching native
    // confirmation arrives. Never replay it or append a second audit outcome.
    if (disposition !== 'uncertain') {
      feed.onDelivery = undefined;
      feed.onDisconnect = undefined;
    }
  };
  const cancel = clock.schedule(30_000, () => {
    settle('uncertain', 'timeout');
    feed.notify({ ...id, disposition: 'uncertain', reason: 'timeout' });
  });
  const lost = () => {
    if (feed.onDisconnect !== lost) return;
    if (!audited) settle('uncertain', 'lost-link');
    feed.onDisconnect = undefined;
    feed.onDelivery = undefined;
  };
  feed.onDisconnect = lost;
  feed.onDelivery = metadata => {
    const { disposition } = metadata;
    if ('inputId' in id ? metadata.inputId !== id.inputId : metadata.requestId !== requestId) return;
    if (disposition !== 'applied' && disposition !== 'refused' && disposition !== 'uncertain') return;
    settle(disposition, disposition === 'refused' ? 'native-refusal' :
      disposition === 'uncertain' ? 'native-uncertain' : undefined);
    return id;
  };
  return lost;
}

export function deliveries(clock: BrokerClock, store: CommandStore): Dispatch {
  return ({ feed, approval, key }, row, payload, _ch, finish) =>
    track(clock, store, feed, row, approval ? { approvalId: approval.approvalId } : { inputId: key },
      payload.t === 'sx.permission' ? payload.requestId : undefined, finish);
}
