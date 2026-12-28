import type { ClaudeFeed, Final, Reading, Ready } from './contract.ts';

export function readings(source: ClaudeFeed, changed: () => void, settle: (value: Final) => void) {
  let unsubscribe: (() => void) | undefined;
  let view: string | undefined;
  let sequence = 0;
  let generation = 0;
  let state: Reading['data'] | undefined;
  let last: Reading['data'] | undefined;
  let measured: Ready | undefined;
  let present = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // A stale set cannot be reinstated by the next control update for that same revision.
  let discarded: string | undefined;
  function discard() {
    if (state?.availability === 'ready') discarded = state.revision;
  }
  function read(reading: Reading | null) {
    if (!reading) {
      clearTimeout(timer);
      state = undefined;
      changed();
      return;
    }
    if (reading.sequence < sequence || reading.sequence === sequence && state) return;
    clearTimeout(timer);
    present = true;
    sequence = reading.sequence;
    const next = reading.data;
    state = next.availability === 'ready' && measured?.revision === next.revision
      ? { ...next, expiresAtMs: Math.min(measured.expiresAtMs, next.expiresAtMs) } : next;
    if (state.change.reason !== 'stale') last = state;
    if (state.availability === 'ready') {
      measured = state;
      const delay = state.expiresAtMs - Date.now();
      if (delay > 0) timer = setTimeout(changed, delay);
      else discard();
    }
    changed();
  }
  function bind(next?: string) {
    if (next === view) return;
    const current = ++generation;
    unsubscribe?.();
    clearTimeout(timer);
    view = next;
    sequence = 0;
    state = undefined;
    unsubscribe = next ? source.subscribe(next, {
      bootstrap({ claude, claudeReceipts }) {
        if (current !== generation) return;
        read(claude);
        for (const receipt of claudeReceipts) if (receipt.disposition !== 'pending') settle(receipt);
      },
      reading(value) { if (current === generation) read(value); },
      result({ data }) { if (current === generation) settle(data); },
      offline() { if (current === generation) read(null); },
    }) : undefined;
  }
  return {
    bind, discard,
    get view() { return view; },
    get present() { return present; },
    get state() { return state; },
    get last() { return last; },
    get stale() {
      return !state || state.change.reason === 'stale' ||
        (state.availability === 'ready' && state.expiresAtMs <= Date.now());
    },
    get selection() {
      if (state?.availability !== 'ready' || state.change.reason === 'stale' || state.revision === discarded) return;
      if (state.expiresAtMs > Date.now()) return state;
      discard();
    },
  };
}
