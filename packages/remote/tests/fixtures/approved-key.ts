import type { KeyObject } from 'node:crypto';

export function approvedKey(input: { publicKey: KeyObject; nodeId: string; enrollmentRef: string }) {
  return (node: string, ref: string) => node === input.nodeId && ref === input.enrollmentRef
    ? { publicKey: input.publicKey, expiresAt: Infinity, operate: true } : undefined;
}
