// SPDX-License-Identifier: Apache-2.0

import { buildCaptureFacts } from "../governance/authority-native.js";
import { projectCapture, type CaptureEvidence } from "./capture-identity.js";
import type { CaptureActivation, LaunchTarget } from "./launch-context.js";
import type { SelectionMetadata } from "./launch-selection.js";
import { captureShareBinding } from "./launch-share.js";

export function captureEvidence(target: LaunchTarget, selected: SelectionMetadata, activation: CaptureActivation,
  shareRevision: string): CaptureEvidence[] {
  const proof = activation.qualification;
  if (!proof) return [];
  try {
    const { bootId } = selected;
    const binding = captureShareBinding(selected.binding, target, shareRevision);
    const measured = buildCaptureFacts(proof.capabilities);
    const facts = measured as unknown as CaptureEvidence["launch"];
    const { hostKind, originAgentSessionId, cliVersion, cliExecutableDigest, providerDialect,
      pluginIdentity, pluginVersion, pluginDigest, matrixDigest, capabilityRevision, sourceRef } = facts;
    if (hostKind !== binding.cli || cliVersion !== activation.executable.version ||
        cliExecutableDigest !== activation.executable.digest || pluginDigest !== activation.assetDigest ||
        providerDialect !== proof.dialect || pluginIdentity !== proof.pluginIdentity || pluginVersion !== proof.pluginVersion ||
        originAgentSessionId !== selected.originAgentSessionId) return [];
    const observed = { pid: target.pid, startedAt: target.startedAt, originAgentSessionId,
      threadId: binding.nativeId, bootId, ownerPid: binding.pid, ownerStart: binding.start };
    const launch = { ...target, ...observed, hostKind, cliVersion, cliExecutableDigest, providerDialect,
      pluginIdentity, pluginVersion, pluginDigest, matrixDigest, capabilityRevision, sourceRef, shareRevision };
    const capabilities = activation.provenance === "installed" ? measured : {
      ...measured,
      bits: Object.fromEntries(Object.entries(measured.bits as Record<string, Record<string, unknown>>)
        .map(([key, bit]) => [key, bit.state === "installed-qualified"
          ? { ...bit, state: "contract-only", receiptDigest: null } : bit])),
    };
    const receipts: CaptureEvidence["receipts"] = {};
    if (activation.provenance === "installed") {
      const keys = Object.keys(proof.receipts) as (keyof typeof receipts)[];
      for (const key of keys) {
        const receipt = proof.receipts[key];
        if (receipt && !keys.some(other => other !== key && proof.receipts[other]?.receiptDigest === receipt.receiptDigest)) {
          receipts[key] = receipt;
        }
      }
    }
    const evidence = { launch, observed, binding, capabilities, receipts };
    return projectCapture(target, shareRevision, evidence, Date.now()) !== null ? [evidence] : [];
  } catch { return []; }
}
