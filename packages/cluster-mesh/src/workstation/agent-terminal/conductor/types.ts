// SPDX-License-Identifier: Apache-2.0
import type { Hand, Session, Spent, Status, TurnEnd, TurnOrigin } from '../types.js';

export interface AutomaticTurn { readonly text: string; readonly origin: TurnOrigin }
export interface Conductor {
  /** The only tool that it adds: one message to a session that wrote. */
  readonly hand: Hand;
  /** Serves this session from now on, and looks at the messages at once. */
  serve(session: Session): void;
  /** Aborted when a message or the loop asks for a turn. */
  wake(): AbortSignal;
  /** The turn that is asked for, or null. */
  take(): AutomaticTurn | null;
  /** Around every turn, those of the owner too. */
  began(): void;
  ended(status: TurnEnd['status']): void;
  spent(more: Spent): void;
  /** After these calls, every session that wrote has its answer: the turn can end without another model call. */
  finished(calls: readonly string[]): boolean;
  /** Why no turn, or no model call inside a turn, can start now; null when it can. */
  turnRefusal(): string | null;
  callRefusal(): string | null;
  status(): NonNullable<Status['conductor']>;
  /** `/loop`: nothing, `on`, `off` or a number of minutes. */
  loop(word: string): string;
  /** `/seat`: the address of this session and who holds the seat. */
  seat(): Promise<string>;
  interrupt(): void;
  stop(): Promise<void>;
}
