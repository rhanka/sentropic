import { HIDDEN, screened } from './conversation/masking.js';

/** Only the person's explicit public name. Never infer it from the host. */
export function workstationName(choice: string | undefined, enrolment: {
  nodeId: string; tenantId: string; meshId: string; enrolmentRef: string;
}): string | undefined {
  if (typeof choice !== 'string' || Buffer.byteLength(choice) > 64 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(choice)) return;
  const label = choice.trim().toLowerCase();
  const ids = [enrolment.nodeId, enrolment.tenantId, enrolment.meshId, enrolment.enrolmentRef];
  if (!label || ids.some(id => label === id.trim().toLowerCase())) return;
  const safe = screened(choice);
  return Buffer.byteLength(safe) <= 64 ? safe : HIDDEN;
}
