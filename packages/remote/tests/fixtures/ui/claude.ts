import type { ClaudeEvents, ClaudeFeed, Final, Model, Reading, Receipt, State } from '../../../src/ui/chat/claude-picker/contract.ts';

export const sonnet: Model = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'Sonnet 5.6', provider: { key: 'anthropic', name: 'Anthropic' } };
export const fable: Model = { ...sonnet, id: 'BBBBBBBBBBBBBBBBBBBBBA', name: 'Fable 5.2' };
export const high = { token: 'high', label: 'High' };
export const medium = { token: 'medium', label: 'Medium' };
export const ready = (revision = 'CCCCCCCCCCCCCCCCCCCCCA', model = sonnet, level: typeof medium | null = medium) => ({
  availability: 'ready' as const, revision, reason: null, expiresAtMs: Date.now() + 30_000,
  current: { model, level }, choices: [
    { ...sonnet, levels: [medium, high] },
    { ...fable, levels: [high, { token: 'max', label: 'Max' }] },
  ],
});
export const empty = { revision: null, expiresAtMs: null, current: { model: null, level: null }, choices: [] as [] };

/** A passive, typed feed. Emit only on the view the test opened. */
export function fakeClaude(view: string) {
  let listener: ClaudeEvents | undefined;
  let sequence = 0;
  let resultSequence = 0;
  function reading(state: State, control = true): Reading {
    return { streamId: 'view:claude', sequence: ++sequence, data: { ...state, change: {
      ready: control && !state.reason, reason: state.reason ?? (control ? null : 'not-controller'),
    } } };
  }
  return {
    subscribe(key, events) {
      if (key === view) listener = events;
      return () => { if (listener === events) listener = undefined; };
    },
    bootstrap(state: State | null, claudeReceipts: Receipt[] = []) {
      listener?.bootstrap({ claude: state && reading(state), claudeReceipts });
    },
    offline() { listener?.offline?.(); },
    read(state: State, control = true) { listener?.reading(reading(state, control)); },
    result(data: Final) { listener?.result({ streamId: 'view:claude-result', sequence: ++resultSequence, data }); },
  } satisfies ClaudeFeed & Record<string, unknown>;
}
