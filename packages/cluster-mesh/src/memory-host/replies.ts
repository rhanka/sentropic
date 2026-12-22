// What the host answers to a hook: a state, a stable reason, sometimes a block.
// An unknown failure becomes one reason: its message could hold a path or a text.
import type { MemoryHostReason } from './host-contract.js';
import type { RecordOutcome } from './journal.js';
import type { HookReplyV1 } from './wire.js';

export type Answer = readonly [HookReplyV1['state'], MemoryHostReason?];
export const NOTHING: Answer = ['duplicate', 'memory-nothing-to-record'];
export const OUTCOMES: Readonly<Record<RecordOutcome, Answer>> = Object.freeze({
  recorded: ['recorded'], duplicate: ['duplicate'], 'text-refused': ['degraded', 'memory-text-refused'], 'text-too-long': ['degraded', 'memory-message-invalid'],
});
/** The codes of the memory service and of this module that have a reason of their own. */
const REFUSALS: Readonly<Record<string, Answer>> = Object.freeze({
  'memory-state-unsafe': ['degraded', 'memory-state-unsafe'], 'memory-enrolment-invalid': ['degraded', 'memory-enrolment-invalid'],
  'memory-store-busy': ['degraded', 'memory-store-busy'], invalid_schema: ['degraded', 'memory-message-invalid'],
  authority_unverified: ['off', 'memory-authority-refused'], session_caller_mismatch: ['off', 'memory-binding-unavailable'],
  memory_journal_disabled: ['off', 'memory-enrollment-absent'], memory_workspace_not_enrolled: ['off', 'memory-enrollment-absent'],
});
export const refusalOf = (error: unknown): Answer => {
  const code = String((error as { readonly code?: unknown } | null)?.code);
  return Object.hasOwn(REFUSALS, code) ? REFUSALS[code]! : ['degraded', 'memory-service-unavailable'];
};
export const reply = ([state, reason]: Answer, block?: string): HookReplyV1 => Object.freeze({
  schemaVersion: 'sentropic.memory-hook-reply/v1', state, ...(reason === undefined ? {} : { reason }), ...(block === undefined ? {} : { block }) });
