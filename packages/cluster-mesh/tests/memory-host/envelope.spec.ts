import { deriveSessionFrontIdempotencyKey, validateRawSessionEventEnvelope } from '@sentropic/engram/session-front-contracts';
import { describe, expect, it } from 'vitest';
import { CLIENT_RIGHTS, issueMandate } from '../../src/memory-host/credentials.js';
import { createPseudonyms, readHookMessage, sessionEventOf, storedText, textDigest, type RecordedMoment } from '../../src/memory-host/envelope.js';
import type { EnrolledWorkspaceV1 } from '../../src/memory-host/registry.js';
import type { VerifiedH2AMandateV1 } from '../../src/runtime/h2a-mandate-verifier.js';
import { message, NOW } from './fixture.js';

const ROOT = '/home/someone/src/secret-client';
const pseudonyms = createPseudonyms('ab'.repeat(32));
const { carrier } = issueMandate({ instance: 'memory:claude', role: 'CONDUCTOR', workspaceId: 'demo-1', rights: CLIENT_RIGHTS,
  issuedAt: NOW.toISOString(), expiresAt: '2027-03-22T14:00:00.000Z' });
const wire = carrier.wireEnvelope as { body: { id: string; expiresAt: string }; signatures: VerifiedH2AMandateV1['signatures'] };
const mandate: VerifiedH2AMandateV1 = { mandateId: wire.body.id, instance: 'memory:claude', role: 'CONDUCTOR', scope: 'demo-1', rights: CLIENT_RIGHTS,
  expiresAt: wire.body.expiresAt, envelopeDigest: carrier.envelopeDigest as `sha256:${string}`, signatures: wire.signatures };
const event = (moment: RecordedMoment, text = 'Oui, fusionne.', cli = 'claude') => sessionEventOf({
  workspace: { workspaceId: 'demo-1', root: ROOT, retentionDays: 365 } as EnrolledWorkspaceV1, pseudonyms, mandate, cli, moment, text, ordinal: 3, entryId: `${moment}/3`,
  session: { sessionPseudoId: pseudonyms.session(cli, 'native-session-1'), derivedWorktreeId: pseudonyms.worktree(ROOT) }, now: NOW, deriveKey: deriveSessionFrontIdempotencyKey });

describe('hook message', () => {
  it('should accept the five CLIs and a later one with the same format version', () => {
    for (const cli of ['claude', 'codex', 'muse', 'vibe', 'agy', 'opencode', 'sentropic-cli']) expect(readHookMessage(message('/w', { cli }))?.cli).toBe(cli);
  });

  it('should refuse any other shape', () => {
    const good = message('/w');
    const { text: _text, ...untold } = good;
    const bad: unknown[] = [null, [], 'x', untold, { ...good, token: 't' }, { ...good, schemaVersion: 'sentropic.memory-hook/v2' }, { ...good, cli: 'Claude' },
      { ...good, moment: 'tool' }, { ...good, moment: 'constructor' }, { ...good, text: '  ' }, { ...good, text: 'é'.repeat(32_769) }, { ...good, masked: -1 },
      { ...good, sessionId: '' }, { ...good, startFolder: 'a\0b' }, { ...message('/w', { moment: 'start' }), text: 'x' }];
    for (const value of bad) expect(readHookMessage(value), JSON.stringify(value)?.slice(0, 80)).toBeUndefined();
    expect(readHookMessage({ ...good, text: 'a'.repeat(65_536) })).toBeDefined();
    for (const moment of ['start', 'compacted', 'end'] as const) expect(readHookMessage(message('/w', { moment }))).toBeDefined();
  });
});

describe('session event', () => {
  it('should pass the published validator of engram for each recorded moment', () => {
    for (const [moment, speakerRole] of [['owner-text', 'owner'], ['owner-answer', 'owner'], ['final-answer', 'assistant']] as const) {
      const valid = validateRawSessionEventEnvelope(event(moment));
      expect(valid, JSON.stringify(valid)).toMatchObject({ ok: true, value: { payload: { speakerRole, hostId: 'claude', boundedTurnText: 'Oui, fusionne.',
        sessionCitation: { entryId: `${moment}/3`, ordinal: 3, contentDigest: textDigest('Oui, fusionne.') } },
      retention: { derivative_rule: 'retain', expires_at: '2027-12-22T14:00:00.000Z' }, mandateRef: { role: 'CONDUCTOR' } } });
    }
  });

  it('should carry neither the native session id nor the folder', () => {
    const text = JSON.stringify(event('owner-text'));
    for (const secret of ['native-session-1', 'secret-client', 'someone']) expect(text).not.toContain(secret);
  });

  it('should give stable pseudonyms that depend on the key, on the CLI and on the session', () => {
    const other = createPseudonyms('cd'.repeat(32));
    const ids = [pseudonyms.session('claude', 's1'), pseudonyms.session('codex', 's1'), pseudonyms.session('claude', 's2'), other.session('claude', 's1')];
    expect(new Set(ids).size).toBe(4);
    expect(createPseudonyms('ab'.repeat(32)).session('claude', 's1')).toBe(ids[0]);
    expect(() => createPseudonyms('')).toThrow(/pseudonym key/);
  });

  it('should store a text in the one form whose digest engram checks', () => {
    const text = storedText('cafe\u0301 \ud800 fin \ud83d\ude00');
    expect(text).toBe('caf\u00e9 \ufffd fin \ud83d\ude00');
    const valid = validateRawSessionEventEnvelope(event('owner-text', text));
    expect(valid.ok && valid.value.payload.kind === 'speech_turn' && valid.value.payload.boundedTurnText).toBe(text);
  });
});
