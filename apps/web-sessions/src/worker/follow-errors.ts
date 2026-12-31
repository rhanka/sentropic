import type { Refusal } from '../../../../packages/llm-mesh/src/sessions/contract.js';

export function failureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (error instanceof Error && error.name === 'QuotaExceededError')
    || /quota_bytes|max_write_operations|quota exceeded/i.test(message) ? 'storage_full' : message;
}

export function followRefusal(error: unknown) {
  const detail = failureCode(error);
  const reason: Refusal = detail === 'stopped' ? 'stopped' : 'site_changed';
  return { type: 'refused' as const, data: { reason, detail } };
}
