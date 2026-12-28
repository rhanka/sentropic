import { isDeepStrictEqual } from 'node:util';
import type { ClaudeAction, ClaudeDoubt, ClaudeFinal } from '#cluster-mesh/trunk';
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

export function trackClaude(clock: BrokerClock, store: CommandStore, feed: ChatFeed, row: Reservation,
  orderId: string, action: ClaudeAction, targetName: string | undefined, initialModel: string | undefined,
  audit: ChatOutcome, release?: () => void) {
  const initialRevision = feed.claudeSource?.revision;
  const capRevision = feed.capabilities?.revision;
  const producer = feed.store.head.producer;
  function settle(receipt: ClaudeFinal) {
    if (feed.onClaudeResult !== accept) return;
    cancel();
    feed.onClaudeResult = feed.onClaudeLost = undefined;
    row.completedAt = clock.now();
    store.complete(row, { status: 200, receipt });
    audit(receipt.disposition === 'inspected' ? 'applied' : receipt.disposition,
      'reason' in receipt ? receipt.reason : undefined);
    if (receipt.disposition === 'uncertain') feed.trustClaude(false);
    if (receipt.disposition === 'inspected') feed.trustClaude(true);
    feed.saveClaude(receipt);
  }
  const lost = (reason: ClaudeDoubt = 'lost-link') => settle({ orderId, disposition: 'uncertain', reason });
  function accept(receipt: ClaudeFinal) {
    if (receipt.orderId !== orderId) return;
    if (receipt.disposition === 'inspected' || receipt.disposition === 'applied') {
      const state = feed.claudeSource;
      if (feed.store.head.producer !== producer || feed.capabilities?.revision !== capRevision || !state || state.availability !== 'ready' ||
          state.expiresAtMs! <= clock.now() || state.revision === initialRevision ||
          state.revision !== receipt.revision || !isDeepStrictEqual(state.current, receipt.current) ||
          ('inspect' in action ? receipt.disposition !== 'inspected' : receipt.disposition !== 'applied' ||
            ('model' in action ? receipt.current.level !== null || receipt.current.model?.name !== targetName :
              receipt.current.model?.name !== initialModel || receipt.current.level?.token !== action.level))) {
        return lost('unproved');
      }
    }
    settle(receipt);
  }
  const cancel = clock.schedule(30_000, () => {
    lost('timeout');
    release?.();
  });
  feed.onClaudeResult = accept;
  feed.onClaudeLost = lost;
  const receipt = { orderId, disposition: 'pending' as const };
  store.complete(row, { status: 202, receipt });
  feed.saveClaude(receipt);
  return lost;
}
