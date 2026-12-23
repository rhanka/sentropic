import { after, type After } from '../connection/websocket.js';

/** The time of the service; a test gives its own. Never given to the rules of a game. */
export interface Clock {
  /** Ms since 1970, for the dates of tickets and keys. It can jump. */
  now(): number;
  /** Ms since some moment, for durations. It never goes back. */
  mono(): number;
  readonly after: After;
}

export const systemClock: Clock = { now: () => Date.now(), mono: () => performance.now(), after };
