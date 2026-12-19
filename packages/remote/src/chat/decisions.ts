// Component values match the one-use mesh decisions. The HTTP API spells out the grant duration.
export const decisions = ['allow', 'deny'] as const;

export function fromHttpDecision(value: unknown): typeof decisions[number] | undefined {
  if (value === 'allow-once') return 'allow';
  if (value === 'deny') return 'deny';
}

export function isRemoteDecision(value: unknown): value is typeof decisions[number] {
  return decisions.some(decision => decision === value);
}
