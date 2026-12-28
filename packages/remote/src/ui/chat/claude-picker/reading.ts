import type { ClaudeFeed, Final, Reading } from './contract.ts';

export function readings(source: ClaudeFeed, changed: () => void, settle: (value: Final) => void) {
  let unsubscribe: (() => void) | undefined;
  let view: string | undefined;
  let sequence = 0;
  let generation = 0;
  let state: Reading['data'] | undefined;
  let present = false;
  let loading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // A stale set cannot be reinstated by the next control update for that same revision.
  let discarded: string | undefined;
  function discard() {
    if (state?.availability === 'ready') discarded = state.revision;
  }
  function read(reading: Reading | null) {
    if (reading && reading.sequence <= sequence) return;
    clearTimeout(timer);
    present = true;
    loading = !reading;
    const next = reading?.data;
    state = next?.availability === 'ready' && state?.revision === next.revision
      ? { ...next, expiresAtMs: Math.min(state.expiresAtMs, next.expiresAtMs) } : next;
    if (reading) sequence = reading.sequence;
    if (state?.availability === 'ready') {
      const delay = state.expiresAtMs - Date.now();
      if (delay > 0) timer = setTimeout(changed, delay);
      else discard();
    } else if (loading) timer = setTimeout(() => { loading = false; changed(); }, 2000);
    changed();
  }
  function bind(next?: string) {
    if (next === view) return;
    const current = ++generation;
    unsubscribe?.();
    clearTimeout(timer);
    view = next;
    sequence = 0;
    state = discarded = undefined;
    loading = present = false;
    unsubscribe = next ? source.subscribe(next, {
      bootstrap({ claude, claudeReceipts }) {
        if (current !== generation) return;
        read(claude);
        for (const receipt of claudeReceipts) if (receipt.disposition !== 'pending') settle(receipt);
      },
      reading(value) { if (current === generation) read(value); },
      result({ data }) { if (current === generation) settle(data); },
    }) : undefined;
  }
  return {
    bind, discard,
    get view() { return view; },
    get present() { return present; },
    get loading() { return loading; },
    get state() { return state; },
    get selection() {
      if (state?.availability !== 'ready' || state.revision === discarded) return;
      if (state.expiresAtMs > Date.now()) return state;
      discard();
    },
  };
}
