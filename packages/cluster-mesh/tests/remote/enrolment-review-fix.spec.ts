// RM-E review fix round 1 (REVIEW-src-r1): regression tests for the
// BLOCKER and MAJOR findings, each written RED before its fix. Frozen
// contract: WET-2.2 section 6 and section 7.7 Suites 8-9.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_META,
  USER_ID,
  enrolNode,
  makeAuthority,
  makeKey,
  type TestKey,
} from './enrolment-testkit.js';
import {
  signEnrolmentPayload,
} from '../../src/node-enrolment/index.js';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const spkiBase64Of = (key: TestKey): string =>
  Buffer.concat([SPKI_PREFIX, Buffer.from(key.publicKey, 'base64')]).toString('base64');

describe('RM-E review fixes: canonical blacklist keys (BLOCKER)', () => {
  it('refuses re-enrolment of a revoked key presented in SPKI encoding', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture, { nodeId: 'node-bl' });
      const record = approved.enrolment;
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID,
      })).ok).toBe(true);
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(true);
      // The same key in SPKI DER base64 must hit the same blacklist entry.
      expect(await fixture.authority.store.isPublicKeyBlacklisted(spkiBase64Of(key))).toBe(true);
      const core = {
        meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic',
        userId: USER_ID,
        nodeId: 'node-bl-2',
        publicKey: spkiBase64Of(key),
        deviceName: 'work-laptop',
        clientMeta: CLIENT_META,
        usages: ['sessions.observe'] as const,
        workspaceScope: 'personal',
        instances: [],
      };
      const reopened = await fixture.authority.openCeremony({
        ...core,
        sig: signEnrolmentPayload(key.privateKey, fixture.authority.ceremonyOpenPayload(core)),
      });
      expect(reopened).toEqual({ ok: false, code: 'public-key-revoked' });
    } finally {
      fixture.close();
    }
  });
});
