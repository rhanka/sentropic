// SPDX-License-Identifier: Apache-2.0
import type { H2AEnvelope } from '../../local/h2a/types.js';
import { ownEnvironment, type Env } from './environment.js';

/** `h2a_inbox` gives the messages without a look at their signature. */
export type Verify = (envelope: Record<string, unknown>, from: string, box: string) => Promise<boolean>;

/** True when a key of `from` that is not revoked signed this very envelope, for this box. The keys are read, nothing is written. */
export function createVerify(env: Env): Verify {
  // Large, and needed only when a message comes.
  let open: Promise<(envelope: H2AEnvelope, from: string) => boolean> | null = null;
  return async (envelope, from, box) => {
    if ((envelope.target as { instance?: unknown } | undefined)?.instance !== box) return false;
    try {
      return (await (open ??= (async () => {
        const [{ createLocalStore }, { verifyEnvelopeSignature }, { canonicalCentralRoot }] = await Promise.all([
          import('../../local/h2a/runtime/local-files/store.js'), import('../../local/h2a/envelope.js'), import('../../local/h2a/runtime/mcp-central-policy.js')]);
        // The rule of h2a, on the environment that its child gets.
        const root = canonicalCentralRoot(ownEnvironment(env));
        const store = createLocalStore({ root, initialize: false, readOnly: true, disableConsentHistoryMaintenance: true, consentTelemetry: () => {} });
        return (signed, by) => store.listInstanceKeys(by).some((key) => verifyEnvelopeSignature(signed, key, { by }));
      })()))(envelope as unknown as H2AEnvelope, from);
    } catch { open = null; return false; }
  };
}
