import type { BrokerClock } from '../broker/protocol.ts';
import type { ChatOutcome } from '../broker/broker.ts';
import type { ChatFeed } from './feed.ts';
import type { Dispatch } from './commands.ts';
import type { Fields } from './projection.ts';
import type { CommandStore, Receipt, Reservation } from './reservations.ts';

type Result = Exclude<Receipt['disposition'], 'pending'>;
type Correlation = { inputId: string } | { approvalId: string };

/** The unknown answers a feed still matches, oldest first. */
const UNPROVEN = 64;

// Do not retain the POST, prompt, permission detail or digest in timer callbacks.
function track(clock: BrokerClock, store: CommandStore, feed: ChatFeed, row: Reservation,
  id: Correlation, requestId: string | undefined, audit: ChatOutcome) {
  let audited = false;
  const producer = feed.store.head.producer;
  // A later write may hold the feed by then: release only what this write set.
  const release = () => {
    if (feed.onDelivery === match) feed.onDelivery = undefined;
    if (feed.onDisconnect === lost) feed.onDisconnect = undefined;
  };
  const settle = (disposition: Result, reason?: string) => {
    cancel();
    const receipt = { ...id, disposition, ...(reason ? { reason } : {}) };
    store.complete(row, { status: 200, receipt });
    if (!audited) {
      audited = true;
      audit(disposition, reason);
    }
    // Never replay an unknown operation or append a second audit outcome. An unknown message
    // blocks another write until a matching native confirmation arrives. An unknown answer holds
    // no next write: only the receipt of its own request can still settle it.
    if (disposition !== 'uncertain') {
      release();
      feed.unproven.delete(match);
    } else if ('approvalId' in id && feed.onDelivery === match) {
      release();
      if (feed.unproven.size >= UNPROVEN) feed.unproven.delete(feed.unproven.values().next().value!);
      feed.unproven.add(match);
    }
  };
  const cancel = clock.schedule(30_000, () => {
    settle('uncertain', 'timeout');
    feed.notify({ ...id, disposition: 'uncertain', reason: 'timeout' });
  });
  const lost = () => {
    if (feed.onDisconnect !== lost) return;
    if (!audited) settle('uncertain', 'lost-link');
    release();
  };
  const match = (metadata: Fields, from: string) => {
    if (from !== producer) return;
    const { disposition } = metadata;
    if ('inputId' in id ? metadata.inputId !== id.inputId : metadata.requestId !== requestId) return;
    if (disposition !== 'applied' && disposition !== 'refused' && disposition !== 'uncertain') return;
    settle(disposition, disposition === 'refused' ? 'native-refusal' :
      disposition === 'uncertain' ? 'native-uncertain' : undefined);
    return id;
  };
  feed.onDisconnect = lost;
  feed.onDelivery = match;
  return lost;
}

export function deliveries(clock: BrokerClock, store: CommandStore): Dispatch {
  return ({ feed, approval, key }, row, payload, _ch, finish) =>
    track(clock, store, feed, row, approval ? { approvalId: approval.approvalId } : { inputId: key },
      payload.t === 'sx.permission' ? payload.requestId : undefined, finish);
}
