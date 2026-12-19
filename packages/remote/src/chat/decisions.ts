// Remote grants apply only to the current native request, even on a wider mesh profile.
export const decisions = ['allow-once', 'deny'] as const;

export function isRemoteDecision(value: unknown): value is typeof decisions[number] {
  return decisions.some(decision => decision === value);
}
