import type { BrowserErrorCode, BrowserFrame } from '../../broker/protocol.ts';
import type { MessageKey } from '../i18n/messages.ts';

/**
 * The gesture that can open the session again. `list`: only the list can. `take`: the terminal stays
 * open, and its control can be asked for again.
 */
export type WayOut = 'retry' | 'reconnect' | 'reload' | 'list' | 'take';
export interface Refusal { readonly say: MessageKey; readonly way: WayOut }
/** What closes every terminal until a person lifts it at the top of the page. */
export type Lock = Extract<BrowserErrorCode, 'killed' | 'node-quarantined' | 'recovery-required'>;

/** Every reason of the site has its sentence and its way out: the type refuses a list with a hole. */
const REFUSALS: Readonly<Record<BrowserErrorCode | 'broker-superseded', Refusal>> = {
  'not-available': { say: 'refused.not-available', way: 'retry' },
  capacity: { say: 'refused.capacity', way: 'retry' },
  'stale-incarnation': { say: 'refused.stale-incarnation', way: 'list' },
  excluded: { say: 'refused.excluded', way: 'list' },
  'not-controller': { say: 'refused.not-controller', way: 'take' },
  'step-up-required': { say: 'refused.step-up-required', way: 'take' },
  'timebox-expired': { say: 'refused.timebox-expired', way: 'reconnect' },
  killed: { say: 'refused.killed', way: 'retry' },
  'node-quarantined': { say: 'refused.node-quarantined', way: 'retry' },
  'recovery-required': { say: 'refused.recovery-required', way: 'retry' },
  'audit-unavailable': { say: 'refused.audit-unavailable', way: 'retry' },
  'broker-generation-unconfirmed': { say: 'refused.broker-generation-unconfirmed', way: 'retry' },
  'broker-superseded': { say: 'refused.broker-superseded', way: 'retry' },
  'protocol-error': { say: 'refused.protocol-error', way: 'reload' },
};

/** The site can know a reason that this page does not know yet. */
export function refusalOf(code: string, retryable: boolean): Refusal {
  return Object.hasOwn(REFUSALS, code) ? REFUSALS[code as BrowserErrorCode] : { say: 'refused.unknown', way: retryable ? 'retry' : 'list' };
}

type Exit = Extract<BrowserFrame, { t: 'term.exit' }>;
/** Why the site closes a terminal for good. The session itself can go on at the workstation. */
const ENDS: Readonly<Record<Exclude<NonNullable<Exit['reason']>, 'recovery-required' | 'broker-superseded'>, MessageKey>> = {
  'opt-out': 'terminal.optOut', killed: 'ended.killed', 'node-quarantined': 'ended.node-quarantined',
  'public-key-revoked': 'ended.public-key-revoked', 'restrictive-pending': 'ended.restrictive-pending',
  'timebox-expired': 'ended.timebox-expired', 'session-expired': 'ended.session-expired',
};

/** Only the workstation can say that a session is over: its record names the life that ended, and the ones of the site never do. */
export function endOf(frame: Exit): MessageKey {
  const reason: string | undefined = frame.reason;
  if (reason !== undefined && Object.hasOwn(ENDS, reason)) return ENDS[reason as keyof typeof ENDS];
  return reason === undefined && 'incarnation' in frame ? 'terminal.ended' : 'ended.unknown';
}
