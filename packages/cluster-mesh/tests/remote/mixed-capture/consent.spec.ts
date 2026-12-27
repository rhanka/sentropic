// SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from 'vitest';
import type { Cli } from '../../../src/workstation/conversation/adapters/contract.js';
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { captureProof, isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { clearShareOptIn, reserveShareRevision, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from '../../workstation/fixtures/remote-agent-sandbox.js';

const selected = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../src/workstation/conversation/adapters/registry.js', async importOriginal => {
  const registry = await importOriginal<typeof import('../../../src/workstation/conversation/adapters/registry.js')>();
  return {
    ...registry,
    createRegistry: () => async (cli: Cli) => ({
      cli,
      probe: async (root: { identity: string; sid: string; pid: number; start: string }) => ({
        state: 'bound', binding: { cli, root, pid: root.pid, start: root.start, cwd: '/same',
          nativeId: selected.get(root.identity) ?? 'same-native-id', sourceKey: 'same-label', version: 'fixture' },
      }),
    }),
  };
});

it('keeps seven colliding native selections isolated across two workstation share stores', async () => {
  const boxes = [createRemoteAgentSandbox(), createRemoteAgentSandbox()];
  const tools: Cli[] = ['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'];
  try {
    const rows = await Promise.all(tools.map(async (tool, index) => {
      const box = boxes[index % boxes.length]!;
      const owner = { id: `terminal-${Math.floor(index / 2)}`, status: 'running' as const, generation: 'same-generation',
        incarnation: 'same-incarnation', pid: process.pid, startedAt: 1, socketPath: '/same' };
      const sid = nativeCatalogueSid(owner.id);
      const reservation = reserveShareRevision();
      const shareRevision = reservation.revision;
      const proof = tool === 'claude' ? undefined : await captureProof(tool, sid, owner, shareRevision);
      if (tool !== 'claude') expect(proof).toMatch(/^[a-f0-9]{64}$/);
      const input = { root: box.root, configDir: box.configDir, env: box.env, sid, owner, tool, shareRevision,
        hostGeneration: owner.generation, incarnation: owner.incarnation };
      expect(setShareOptIn({ ...input, reservation, liveChat: true, historyConsent: HISTORY_CONSENT,
        ...(proof && tool !== 'claude' ? { captureConsent: { tool, proof } } : {}) }).ok).toBe(true);
      return input;
    }));
    expect(await Promise.all(rows.map(row => isConversationAllowed(row)))).toEqual(tools.map(() => true));
    for (const [index, row] of rows.entries()) {
      const other = boxes[(index + 1) % boxes.length]!;
      expect(await isConversationAllowed({ ...row, root: other.root, configDir: other.configDir, env: other.env })).toBe(false);
      expect(await isConversationAllowed({ ...row, tool: tools[(index + 1) % tools.length]! })).toBe(false);
    }
    const codex = rows[1]!;
    selected.set(JSON.stringify([codex.sid, codex.owner.generation, codex.owner.incarnation, codex.shareRevision]), 'replacement');
    expect(await isConversationAllowed(codex)).toBe(false);
    const gemini = rows[2]!;
    expect(clearShareOptIn(gemini.sid, gemini).ok).toBe(true);
    expect(await Promise.all(rows.map(row => isConversationAllowed(row)))).toEqual([true, false, false, true, true, true, true]);
  } finally {
    selected.clear();
    for (const box of boxes) box.dispose();
  }
});
