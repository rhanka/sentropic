/** One authorized view. The reader supplies validated events outside the chat cursor. */
export type Off = 'tool' | 'version' | 'no-guard' | 'route' | 'layout' | 'denied';
export type Block = 'busy' | 'queued' | 'card' | 'draft' | 'recent-human' | 'unsafe-screen';
export type Refusal = Off | Block | 'not-controller' | 'revoked' | 'deadline' | 'stale' | 'conflict'
  | 'unchanged' | 'reread-required' | 'timeout';
export type Doubt = 'control-lost' | 'lost-link' | 'timeout' | 'unproved' | 'unclean';
export type Model = { id: string; name: string; provider: { key: 'anthropic'; name: 'Anthropic' } };
export type Level = { token: string; label: string };
export type Choice = Model & { levels: Level[] };
export type Current = { model: Model | null; level: Level | null };
export type Ready = {
  availability: 'ready'; reason: null; revision: string; expiresAtMs: number;
  current: { model: Model; level: Level | null }; choices: Choice[];
};
type Empty = { revision: null; expiresAtMs: null; current: { model: null; level: null }; choices: [] };
export type State = Ready | (Empty & (
  | { availability: 'unavailable'; reason: Off }
  | { availability: 'busy'; reason: Block }
  | { availability: 'inspect'; reason: null }
));
export type Reading = {
  streamId: 'view:claude'; sequence: number;
  data: State & { change: { ready: boolean; reason: Off | Block | 'not-controller' | null } };
};

export type Action = { inspect: true } | { revision: string; model: string; allowReread?: boolean }
  | { revision: string; level: string };
export type Success = { orderId: string; disposition: 'inspected' | 'applied'; revision: string; current: Current };
export type Final = Success | { orderId: string; disposition: 'refused'; reason: Refusal }
  | { orderId: string; disposition: 'uncertain'; reason: Doubt };
export type Receipt = Final | { orderId: string; disposition: 'pending' };

export interface ClaudeEvents {
  bootstrap(data: { claude: Reading | null; claudeReceipts: Receipt[] }): void;
  reading(value: Reading): void;
  result(value: { streamId: 'view:claude-result'; sequence: number; data: Final }): void;
}

export interface ClaudeFeed {
  /** Silence means the extension is absent. Only an explicit null starts discovery. */
  subscribe(view: string, events: ClaudeEvents): () => void;
}
