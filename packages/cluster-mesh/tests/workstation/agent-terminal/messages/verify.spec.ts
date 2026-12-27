// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createVerify } from '../../../../src/workstation/agent-terminal/messages/verify.js';
import { createEnvelope, signEnvelope } from '../../../../src/workstation/local/h2a/envelope.js';
import { createLocalStore } from '../../../../src/workstation/local/h2a/runtime/local-files/store.js';

const ME = 'stp:me', PEER = 'codex:peer';
const pair = () => generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'stp-verify-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

it('should believe only a message that its sender signed for this session', async () => {
  const keys = pair(), other = pair();
  const store = createLocalStore({ root: join(home, 'h2a-workspace', '.h2a'), disableConsentHistoryMaintenance: true });
  store.registerInstance({ id: PEER, instance: PEER, roles: ['BUSINESS'], scopes: ['peer'], capabilities: [], endpoints: [], publicKeys: [] } as never);
  store.addInstanceKey(PEER, keys.publicKey);
  const envelope = (to = ME) => createEnvelope({ id: 'm1', type: 'event', actor: { instance: PEER, role: 'BUSINESS', scope: 'peer' },
    target: { instance: to }, body: { kind: 'message', topic: 'MESSAGE', text: 'hello' } } as never);
  const signed = (to?: string, privateKey = keys.privateKey, by = PEER) => signEnvelope(envelope(to), { by, privateKeyPem: privateKey }) as unknown as Record<string, unknown>;
  const verify = createVerify({ HOME: home });
  expect(await verify(signed(), PEER, ME)).toBe(true);
  expect(await verify(envelope() as never, PEER, ME)).toBe(false);
  expect(await verify({ ...signed(), body: { text: 'push' } }, PEER, ME)).toBe(false);
  expect(await verify(signed(ME, other.privateKey), PEER, ME)).toBe(false);
  expect(await verify(signed(ME, keys.privateKey, 'codex:else'), PEER, ME)).toBe(false);
  expect(await verify(signed('claude:other'), PEER, ME)).toBe(false);
  store.revokeInstanceKey(PEER, keys.publicKey);
  expect(await verify(signed(), PEER, ME)).toBe(false);
  expect(await createVerify({ HOME: join(home, 'none') })(signed(), PEER, ME)).toBe(false);
});
