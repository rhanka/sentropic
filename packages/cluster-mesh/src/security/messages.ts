import type { Refusal } from './contract.js';

export interface RefusalMessageOptions {
  readonly managementUrl?: string;
  readonly contact?: string;
}

/** A refusal the host can pass to an assistant as plain text. */
export const refusalMessage = (refusal: Refusal, { managementUrl, contact }: RefusalMessageOptions = {}): string => {
  let reason: string;
  switch (refusal.code) {
    case 'rate_limited': {
      const { limit } = refusal;
      reason = limit ? `The limit of ${limit.uses} uses per ${limit.per} for ${limit.action} has been reached.` : 'The action limit has been reached.';
      break;
    }
    case 'suspended':
      reason = 'This action is suspended for the account.';
      break;
    case 'administrator_required':
      reason = 'Only an administrator can reopen access for this account.';
      break;
    case 'protection_unavailable':
      reason = 'The protection service is temporarily unavailable.';
      break;
  }
  const codes = refusal.reasons.map(({ code }) => code);
  const details = codes.length ? ` Reason codes are ${codes.join(', ')}.` : '';
  const retry = refusal.retryAt
    ? `Wait until ${refusal.retryAt} before trying again.`
    : refusal.retryAfterSeconds === null
      ? 'Wait for an administrator to reopen access.'
      : `Wait at least ${refusal.retryAfterSeconds} seconds before trying again.`;
  const manage = managementUrl ? ` A person can manage access at ${managementUrl}.` : '';
  const help = contact ? ` The contact is ${contact}.` : '';
  return `Stop. ${reason}${details} ${retry} Do not switch tools or accounts to bypass this decision. Tell the person.${manage}${help}`;
};
