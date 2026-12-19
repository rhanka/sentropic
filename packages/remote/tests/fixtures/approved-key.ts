import type { KeyObject } from 'node:crypto';

export function approvedKey(input: { publicKey: KeyObject; nodeId: string; enrolmentRef: string }) {
  return (node: string, ref: string) => node === input.nodeId && ref === input.enrolmentRef
    ? { publicKey: input.publicKey, expiresAt: Infinity, operate: true } : undefined;
}
