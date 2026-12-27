// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import type { Cli } from '../../../src/workstation/conversation/adapters/contract.js';
import { projectCapture, type CaptureEvidence } from '../../../src/workstation/local/h2a/runtime/remote-agent/capture-identity.js';
import { captureEvidence } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-evidence.js';
import type { CaptureActivation } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-context.js';

function capture(cli: Cli) {
  const target = { ok: true as const, sid: 'fixture', cliHost: cli, nativeId: 'pty', socketPath: '/fixture.sock',
    generation: 'generation', incarnation: 'incarnation', pid: 29, startedAt: 20 };
  const sourceRef = { sourceGeneration: 1, sourceSessionId: 'main', streamIncarnation: 'source' };
  const digest = 'b'.repeat(64);
  const owner = { pid: target.pid, startedAt: target.startedAt, threadId: 'main', originAgentSessionId: 'origin',
    bootId: 'c6aa5039-ec55-426f-bfae-48c442994935', ownerPid: 31, ownerStart: '159' };
  const pins = { hostKind: cli, cliVersion: '1', cliExecutableDigest: digest, providerDialect: 'native', pluginIdentity: null,
    pluginVersion: null, pluginDigest: null, matrixDigest: digest, capabilityRevision: 1, sourceRef };
  const launch = { ...target, ...owner, ...pins, shareRevision: 'share' };
  const binding = { root: { sid: target.sid, identity: 'fixture', pid: target.pid, start: '100', uid: 1000 },
    cli, pid: 31, start: '159', cwd: '/fixture', nativeId: 'main', sourceKey: 'fixture', version: '1' };
  const baseBit = { state: 'contract-only', producerRef: 'producer', cliVersion: '1', dialect: 'native',
    executableDigest: digest, pluginDigest: null, receiptDigest: null, sourceGap: null };
  const claimed = { ...baseBit, state: 'installed-qualified', receiptDigest: digest };
  const columns = ['typed-message', 'typed-tool-call', 'typed-tool-result', 'permission-request', 'permission-response',
    'literal-input', 'pty-fallback', 'sub-agent-call-attribution'].map(column =>
    ({ column, state: 'gap', cliVersion: '1', dialect: 'native', receiptDigest: null, sourceGap: null }));
  const capabilities = { ...pins, format: 'h2a.session-capture/1', kind: 'capabilities',
    matrixSource: 'H2A_HOST_HOOK_CAPABILITIES', convergenceManifestDigest: null, providerTupleDigest: digest,
    rc0CapabilitiesDigest: digest, declaredLosses: [], pointOrdering: [], originAgentSessionId: 'origin', columns,
    bits: { ptyBytes: claimed, structuredDeltas: claimed, completePermissionContext: baseBit,
      literalInput: baseBit, permissionResponse: claimed } };
  const receipt = { producerRef: 'producer', receiptDigest: digest, expiresAt: 100 };
  const evidence: CaptureEvidence = { launch, observed: owner, binding, capabilities,
    receipts: { ptyBytes: receipt, permissionResponse: { ...receipt, decisions: ['allow-once', 'allow-always', 'deny'] } } };
  return { target, evidence };
}

describe('per-tool capture evidence', () => {
  it.each(['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'] as const)(
    'projects %s using independent current witnesses for each bit', cli => {
      const { target, evidence } = capture(cli);
      expect(projectCapture(target, 'share', evidence, 99)).toEqual({
        ptyBytes: 'installed-qualified', structuredDeltas: 'unavailable', completePermissionContext: 'contract-only',
        literalInput: 'contract-only', permissionResponse: cli === 'claude' ? 'installed-qualified' : 'unavailable',
      });
      expect(projectCapture(target, 'share', evidence, 100)?.ptyBytes).toBe('unavailable');
      expect(projectCapture({ ...target, cliHost: null }, 'share', evidence, 99)).toBeNull();
      expect(projectCapture(target, 'other-share', evidence, 99)).toBeNull();
      expect(projectCapture(target, 'share', { ...evidence, observed: { ...evidence.observed, ownerStart: '160' } }, 99)).toBeNull();
    },
  );
});

it('joins live selection and matrix while keeping fixture claims contract-only', () => {
  const { target, evidence } = capture('opencode');
  const digest = 'a'.repeat(64);
  const measured = evidence.capabilities as { bits: Record<string, object> };
  const capabilities = {
    ...measured, pluginIdentity: 'observer', pluginVersion: '1', pluginDigest: digest,
    bits: Object.fromEntries(Object.entries(measured.bits).map(([key, value]) => [key, { ...value, pluginDigest: digest }])),
  };
  const activation: CaptureActivation = {
    provenance: 'fixture', executable: { path: '/fixture', version: '1', digest: evidence.launch.cliExecutableDigest },
    assetDigest: digest, node: '/fixture/node', overlay: async () => ({}), observe: async () => null, producer: async () => false,
    qualification: { capabilities, receipts: evidence.receipts, dialect: 'native', pluginIdentity: 'observer', pluginVersion: '1' },
  };
  const selected = { bootId: evidence.observed.bootId, binding: evidence.binding!, originAgentSessionId: 'origin' };
  const [joined] = captureEvidence(target, selected, activation, 'share');
  expect(joined?.receipts).toEqual({});
  expect(projectCapture(target, 'share', joined!, 99)?.structuredDeltas).toBe('contract-only');
  expect(projectCapture({ ...target, incarnation: 'other' }, 'share', joined!, 99)).toBeNull();
  expect(captureEvidence(target, { ...selected, originAgentSessionId: 'other' }, activation, 'share')).toEqual([]);
  expect(captureEvidence(target, selected, { ...activation, qualification: undefined }, 'share')).toEqual([]);
});
