// src/memory-host/wire.ts
export type KnownMemoryCli = 'claude' | 'codex' | 'muse' | 'vibe' | 'agy';
export type MemoryCli = KnownMemoryCli | (string & {});
/** A hook may send a message again only before any newer event of the same session,
 * and never keeps one to send it later: only the last event is recognised as a repeat. */
export interface HookMessageV1 {
  readonly schemaVersion: 'sentropic.memory-hook/v1';
  readonly cli: MemoryCli;
  readonly moment: 'start' | 'compacted' | 'owner-text' | 'owner-answer' | 'final-answer' | 'end';
  readonly sessionId: string; // native id, replaced by a pseudonym in the service
  readonly startFolder: string; // folder where the session started; turned into a worktree id, never stored
  readonly text?: string;     // already masked, at most 65,536 bytes
  readonly masked: number;    // number of masked passages
}
export interface HookReplyV1 {
  readonly schemaVersion: 'sentropic.memory-hook-reply/v1';
  readonly state: 'recorded' | 'duplicate' | 'off' | 'degraded';
  readonly reason?: string;   // stable code, never text
  readonly block?: string;    // at most 7,500 bytes, on 'start' and 'compacted'
}
