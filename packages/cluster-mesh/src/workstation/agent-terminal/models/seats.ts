import type { Account } from './h2a.js';
import type { Outcome } from './outcomes.js';

/** The seats that `h2a llm-mesh account enroll` can enrol, and the provider that the gateway names for each one. */
export const SEATS = [
  { seat: 'mistral-vibe', provider: 'mistral', name: 'Mistral Vibe', tools: true },
  { seat: 'muse', provider: 'muse', name: 'Meta Muse', tools: true },
  { seat: 'cloud-code', provider: 'gemini', name: 'Google Cloud Code', tools: true },
  { seat: 'codex', provider: 'openai', name: 'OpenAI Codex', tools: true },
  // The Claude seat refuses every request that carries tools (`packages/llm-mesh/src/node/claude-code-cli-runner.ts`).
  { seat: 'claude-code', provider: 'anthropic', name: 'Claude Code', tools: false },
] as const;
type Seat = (typeof SEATS)[number];

/** `refused`: the provider refuses the program itself, so a new login repairs nothing. */
export type SeatState = 'ready' | 'refused' | 'login' | 'none';
export type SeatRow = Seat & { readonly state: SeatState; readonly accounts: number; readonly code?: string };

/** The refusal of a program stands until a later call works or a later account is enrolled. */
export function refusalOf(provider: string, accounts: readonly Account[], outcomes: readonly Outcome[]): Outcome | null {
  const seat = SEATS.find((entry) => entry.provider === provider)?.seat;
  const last = outcomes.filter((entry) => entry.provider === provider && (entry.kind === 'answered' || entry.kind === 'program-refused')).at(-1);
  if (last?.kind !== 'program-refused') return null;
  return accounts.some((account) => account.seat === seat && Date.parse(account.createdAt) > Date.parse(last.at)) ? null : last;
}

export function seatRows(accounts: readonly Account[], outcomes: readonly Outcome[]): readonly SeatRow[] {
  return SEATS.map((entry): SeatRow => {
    const mine = accounts.filter(({ seat }) => seat === entry.seat);
    const refusal = refusalOf(entry.provider, accounts, outcomes);
    if (mine.length > 0 && refusal) return { ...entry, state: 'refused', accounts: mine.length, code: refusal.code };
    const state = mine.some(({ status }) => status === 'active') ? 'ready' : mine.length > 0 ? 'login' : 'none';
    return { ...entry, state, accounts: mine.length };
  });
}
