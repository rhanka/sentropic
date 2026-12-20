import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DOSSIER_RETURN_RETENTION_MS,
  DOSSIER_RETURN_CLOSE_TOOL_NAME,
  DOSSIER_RETURN_REGISTER_TOOL_NAME,
  createDossierReturnTools,
  formatDossierNativeMessageId,
  registrationSourceId,
} from '../src/dossier-return/index.js';
import {
  baseDossierInput, closeAllDossierFixtures, dossierBackends,
  openDossierFixture, otherCtx, otherMsgCtx, ownerCtx, ownerMsgCtx,
} from './dossier-return-fixture.js';

afterEach(async () => { await closeAllDossierFixtures(); });

describe.each(dossierBackends)('dossier-return registration store and tools (%s)', (backend) => {
  it('registers idempotently with server-minted opaque mailbox bound to (owner, relay) and 14-day default', async () => {
    const fixture = await openDossierFixture(backend);
    const tools = createDossierReturnTools({ store: fixture.store });
    expect(tools.definitions.map((d) => d.name)).toEqual([
      DOSSIER_RETURN_REGISTER_TOOL_NAME, DOSSIER_RETURN_CLOSE_TOOL_NAME,
    ]);

    const first = await tools.register(baseDossierInput(), ownerCtx);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('Expected register success');
    expect(first.outcome).toBe('registered');
    expect(first.registration.ownerPrincipalId).toBe('owner-1');
    expect(first.registration.mailboxId).toMatch(/^dmb_[A-Za-z0-9_-]+$/);
    expect(first.registration.registrationId).toMatch(/^drg_[A-Za-z0-9_-]+$/);
    expect(Date.parse(first.registration.closeAfter) - Date.parse(first.registration.createdAt))
      .toBe(DEFAULT_DOSSIER_RETURN_RETENTION_MS);

    const replay = await tools.register(baseDossierInput(), ownerCtx);
    expect(replay).toEqual({ ...first, outcome: 'idempotent_replay' });
    await expect(tools.register(baseDossierInput({ documentDigest: 'sha256:' + 'b'.repeat(64) }), ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'idempotency_conflict' });

    const secondArt = await tools.register(baseDossierInput({ artifactId: 'art-2' }), ownerCtx);
    if (!secondArt.ok) throw new Error('Expected second register success');
    expect(secondArt.registration.mailboxId).toBe(first.registration.mailboxId);
    expect(secondArt.registration.registrationId).not.toBe(first.registration.registrationId);

    const otherRelay = await tools.register(baseDossierInput({ relay: 'focus:dossier-return:999888777666' }), ownerCtx);
    if (!otherRelay.ok) throw new Error('Expected other relay register');
    expect(otherRelay.registration.mailboxId).not.toBe(first.registration.mailboxId);

    expect(await fixture.messaging.mailboxOwner(first.registration.mailboxId)).toBe('owner-1');
    await expect(fixture.messaging.pop({ context: otherMsgCtx, mailboxId: first.registration.mailboxId }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });

    await fixture.store.incrementOtherComments(first.registration.registrationId);
    const repub = await tools.register(
      baseDossierInput({ releaseId: 'rel-2', documentDigest: 'sha256:' + 'c'.repeat(64) }), ownerCtx,
    );
    if (!repub.ok) throw new Error('Expected republish');
    expect(repub.outcome).toBe('republished');
    expect(repub.registration.currentReleaseId).toBe('rel-2');
    expect(repub.registration.releases.map((r) => r.releaseId)).toEqual(['rel-1', 'rel-2']);
    expect(repub.registration.otherComments).toBe(1);

    await fixture.reopen();
    await expect(fixture.store.get({ context: ownerCtx, registrationId: first.registration.registrationId }))
      .resolves.toEqual({ ok: true, registration: repub.registration });
    await expect(fixture.store.get({ context: otherCtx, registrationId: first.registration.registrationId }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
  });

  it('rejects body-supplied ownerPrincipalId, mailboxId, repoRoot, and non-native-required proof', async () => {
    const fixture = await openDossierFixture(backend);
    const tools = createDossierReturnTools({ store: fixture.store });
    const base = baseDossierInput();
    await expect(tools.register({ ...base, ownerPrincipalId: 'spoofed' }, ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'invalid_input' });
    await expect(tools.register({ ...base, mailboxId: 'chosen-by-caller' }, ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'invalid_input' });
    await expect(tools.register({ ...base, requester: { ...base.requester, repoRoot: '/secret/path' } }, ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'invalid_input' });
    await expect(tools.register({ ...base, questions: [{ ...base.questions[0]!, proof: 'claim-ok' }] }, ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'invalid_input' });
    await expect(tools.register(base, { principalId: '   ' }))
      .resolves.toEqual({ ok: false, reason: 'forbidden' });
  });

  it('closes registration with purge of leased deliveries and blocks other principals', async () => {
    const fixture = await openDossierFixture(backend);
    const tools = createDossierReturnTools({ store: fixture.store });
    const reg = await tools.register(baseDossierInput(), ownerCtx);
    if (!reg.ok) throw new Error('Expected register');
    const { registrationId, mailboxId, relay } = reg.registration;

    await expect(fixture.store.hasOpenRegistration({ ownerPrincipalId: 'owner-1', relay })).resolves.toBe(true);
    await fixture.messaging.putWithRegistration({
      context: ownerMsgCtx, destination: { kind: 'mailbox', mailboxId }, idempotencyKey: 'dra:abc',
      payload: { contentType: 'application/json', value: { kind: 'decision-answer' } },
    }, registrationId);
    const popped = await fixture.messaging.pop({ context: ownerMsgCtx, mailboxId });
    if (!popped.ok || popped.outcome !== 'delivery') throw new Error('Expected leased delivery');

    await expect(tools.close({ registrationId }, otherCtx)).resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(tools.close({ registrationId }, ownerCtx)).resolves.toMatchObject({
      ok: true, outcome: 'closed', registrationId, mailboxId, purgedDeliveries: 1, purgedMessages: 1,
    });
    await expect(fixture.store.hasOpenRegistration({ ownerPrincipalId: 'owner-1', relay })).resolves.toBe(false);
    await expect(fixture.messaging.ack({
      context: ownerMsgCtx, deliveryId: popped.delivery.deliveryId,
      leaseId: popped.delivery.lease.leaseId, ackIdempotencyKey: 'late', disposition: { kind: 'processed' },
    })).resolves.toEqual({ ok: false, reason: 'delivery_not_found' });
    await expect(tools.close({ registrationId }, ownerCtx))
      .resolves.toMatchObject({ ok: true, outcome: 'already_closed', purgedDeliveries: 0, purgedMessages: 0 });
    await expect(tools.register(baseDossierInput({ releaseId: 'rel-after-close' }), ownerCtx))
      .resolves.toEqual({ ok: false, reason: 'registration_closed' });
  });

  it('exposes F2 nativeMessageId and per-registration sourceId helpers', () => {
    expect(formatDossierNativeMessageId({ commentId: 'c1', editedAt: null, archived: false })).toBe('c1@orig@live');
    expect(formatDossierNativeMessageId({ commentId: 'c1', editedAt: null, archived: true })).toBe('c1@orig@archived');
    expect(formatDossierNativeMessageId({ commentId: 'c1', editedAt: '2030-01-02T00:00:00.000Z', archived: true }))
      .toBe('c1@2030-01-02T00:00:00.000Z@archived');
    expect(registrationSourceId('drg_abc')).toBe('dossier-return:drg_abc');
  });
});
