// MEM-C1 round 2: the published host adapter over the durable service. Session,
// membership, enrollment, mandate and ingest are the production path on SQLite;
// the governed tools are a probe here and real in h2a-host-removal.spec.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mesh from '../../src/index.js';
import { openSqliteSessionDb } from '../../src/compose/memory.js';
import {
  AGENT, ASSIGNED, FOREIGN, OWNER, TENANT, WORKSPACE, digest, mandateFor, openClosingService, revocableTrustRoot, scope, session, sessionEvent,
} from './closing-host.js';
import { CONDUCTOR, HOST_BINDING_REF, OTHER, OUTSIDER, POLICY, callOf, openCentral, withToolProbe } from './h2a-central.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const open = async (enrolled = true) => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-c1-host-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const trust = revocableTrustRoot();
  const opened = await openClosingService({ trustRoot: trust.root,
    sessionDb: openSqliteSessionDb({ path: join(dir, 'session.db'), scope, principalId: 'memory-service' }) });
  cleanups.push(() => opened.service.close());
  let decisions = 0;
  const enroll = (value: boolean) => opened.service.enrollment.set(
    { enrolled: value, idempotencyKey: `opt-${decisions += 1}`, reasonRef: 'fixture:owner-request' }, OWNER);
  if (enrolled) await enroll(true);
  const probe = withToolProbe(opened.service);
  const central = await openCentral(probe.service, async () => { throw new Error('the probe asks for no context'); });
  return { ...central, ...trust, enroll, requests: probe.requests, service: opened.service, governedService: probe.service,
    port: central.registration.service(CONDUCTOR) };
};
const turn = (name: string, ordinal = 1, text = `work event ${ordinal}`) => ({
  citation: { sessionId: session(name).sessionPseudoId, entryId: `entry-${ordinal}`, ordinal, contentDigest: digest(text) },
  metamodelClass: 'raw_event', payloadDigestSha256: digest(text), idempotencyKey: `event-${name}-${ordinal}`, transcriptUtf8: text });
const refusedWith = (code: string) => expect.objectContaining({ code });

describe('the published h2a memory host adapter', { timeout: 60_000 }, () => {
  it('publishedAdapterResolvesOnlyTheClosedCarrierOfAVerifiedMember', async () => {
    const { adapter, refusals } = await open();
    const resolve = (carrier: unknown, principalRef = CONDUCTOR, mandate?: { header: string }) =>
      adapter.resolveSession(carrier as never, { ...callOf('a', mandate), principalRef });
    const binding = { tenant_id: TENANT, workspace_id: WORKSPACE, derived_worktree_id: session('a').derivedWorktreeId,
      session_pseudo_id: session('a').sessionPseudoId, reader_is_local: false, reader_content_authorized: false };
    const enrollment = { workspace_id: WORKSPACE, enrolled: true };
    expect(await resolve(session('a'))).toEqual({ binding, enrollment });
    expect(await resolve(session('a'), CONDUCTOR, ASSIGNED)).toEqual({ enrollment,
      binding: { ...binding, role_ref: 'AGENTS', mandate_digest: ASSIGNED.carrier.envelopeDigest } });
    for (const carrier of [undefined, null, {}, { ...session('a'), tenantId: TENANT }, { sessionPseudoId: 'a' }, [session('a')]]) {
      expect(await resolve(carrier)).toBeNull();
    }
    expect(refusals.splice(0).map((event) => event.code)).toEqual(Array(6).fill('memory_session_carrier_invalid'));
    expect(await resolve(session('a'), 'claude:unknown')).toBeNull();
    expect(await resolve(session('a'), OUTSIDER)).toBeNull();
    expect(await resolve(session('a'), OTHER), 'the first caller of a session keeps it').toBeNull();
    for (const mandate of [AGENT, FOREIGN, { header: 'not-a-mandate' }]) expect(await resolve(session('a'), CONDUCTOR, mandate)).toBeNull();
    expect(refusals).toEqual([...Array(2).fill('memory_caller_unverified'), ...Array(4).fill('memory_session_unverified')]
      .map((code, index) => ({ operation: 'resolveSession', principalRef: ['claude:unknown', OUTSIDER, OTHER][index] ?? CONDUCTOR, code })));
  });

  it('aCallMetaThatIsNotARecordIsACodedCarrierRefusal', async () => {
    const { port, refusals } = await open();
    // A carrier travels in `_meta`; anything else there is refused by code, never a TypeError.
    for (const meta of [null, undefined, 'carrier', 42, true, []]) {
      const call = { ...callOf('a', ASSIGNED), meta } as never;
      expect(await port.resolveSession(call), 'no binding for a call whose _meta is not a record').toBeNull();
      await expect(port.callTool('engram_memory_search', {}, call)).rejects.toEqual(refusedWith('memory_session_carrier_invalid'));
      await expect(port.ingest(turn('a', 3), call)).rejects.toEqual(refusedWith('memory_session_carrier_invalid'));
    }
    expect(refusals).toHaveLength(18);
    expect(refusals.every((event) => event.code === 'memory_session_carrier_invalid')).toBe(true);
  });

  it('twoInstalledCopiesOfThePackageShareOneHostBindingNamespace', async () => {
    const { governedService, members, requests } = await open();
    vi.resetModules();
    const copy = await import('../../src/index.js');
    expect(copy, 'a second module instance, as two installed copies are').not.toBe(mesh);
    const binding = { service: governedService, resolveMembership: (ref: string) => members.get(ref) ?? null,
      resolveContext: () => ({ hostScope: 'host-demo' }) };
    const unregister = mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => binding);
    cleanups.push(unregister);
    const adapter = await copy.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF });
    expect(adapter.contract).toBe('sentropic.h2a-memory-host/v1');
    expect(await adapter.callTool('engram_memory_search', { query: 'q' }, { ...callOf('a'), principalRef: CONDUCTOR }))
      .toEqual({ ok: true, probe: 'engram_memory_search' });
    expect(requests, 'the other copy drove the bound host').toHaveLength(1);
    expect(() => copy.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => binding)).toThrow(refusedWith('memory_host_binding_conflict'));
    unregister();
    await expect(copy.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF })).rejects.toEqual(refusedWith('memory_host_unbound'));
  });

  it('anAlienProcessGlobalHostRegistryIsRefusedNotAdopted', async () => {
    const { service } = await open();
    const slot = Symbol.for('sentropic.h2a-memory-host.host-bindings/v1');
    const slots = globalThis as unknown as Record<symbol, unknown>;
    const alien = { version: 2, bindings: new Map() };
    slots[slot] = alien;
    cleanups.push(() => { delete slots[slot]; });
    const binding = { service, resolveMembership: () => null, resolveContext: () => ({}) };
    expect(() => mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => binding)).toThrow(refusedWith('memory_host_binding_invalid'));
    await expect(mesh.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF })).rejects.toEqual(refusedWith('memory_host_binding_invalid'));
    expect(slots[slot], 'the alien slot is never overwritten').toBe(alien);
  });

  it('should freeze the registry while allowing registration and removal', async () => {
    const { service } = await open();
    const unregister = mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF,
      () => ({ service, resolveMembership: () => null, resolveContext: () => ({}) }));
    cleanups.push(unregister);
    const slot = Symbol.for('sentropic.h2a-memory-host.host-bindings/v1');
    const registry = (globalThis as unknown as Record<symbol, object>)[slot]!;
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Reflect.set(registry, 'bindings', new Map())).toBe(false);
    expect(Reflect.set(registry, 'version', 2)).toBe(false);
    unregister();
    await expect(mesh.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF })).rejects.toEqual(refusedWith('memory_host_unbound'));
  });

  it('should refuse inherited registry fields and non-callable bindings by code', async () => {
    const slot = Symbol.for('sentropic.h2a-memory-host.host-bindings/v1');
    const slots = globalThis as unknown as Record<symbol, unknown>;
    const previous = slots[slot];
    cleanups.push(() => { if (previous === undefined) delete slots[slot]; else slots[slot] = previous; });
    const bindings = new Map<string, unknown>();
    const invalid = refusedWith('memory_host_binding_invalid');
    const check = async (registry: object) => {
      slots[slot] = registry;
      await expect(mesh.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF })).rejects.toEqual(invalid);
      expect(() => mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => { throw new Error('unexpected opener'); })).toThrow(invalid);
      expect(slots[slot]).toBe(registry);
    };
    await check(Object.assign(Object.create({ version: 1 }), { bindings }));
    await check(Object.assign(Object.create({ bindings }), { version: 1 }));
    for (const value of [null, undefined, 'invalid', 42, {}]) {
      bindings.set(HOST_BINDING_REF, value);
      await check(Object.freeze({ version: 1, bindings }));
      expect(bindings.has(HOST_BINDING_REF)).toBe(true);
      expect(bindings.get(HOST_BINDING_REF)).toBe(value);
    }
  });

  it('everyOperationRevalidatesMembershipEnrollmentAndAuthority', async () => {
    const { port, members, enroll, requests, revokeIssuer, service } = await open(false);
    const operations = [() => port.ingest(turn('a', 2), callOf('a', ASSIGNED)), () => port.callTool('engram_memory_search', {}, callOf('a', ASSIGNED))];
    expect(await port.resolveSession(callOf('a'))).toMatchObject({ enrollment: { enrolled: false } });
    for (const operation of operations) await expect(operation()).rejects.toEqual(refusedWith('memory_workspace_not_enrolled'));
    await enroll(true);
    await port.ingest(turn('a'), callOf('a', ASSIGNED));
    await port.callTool('engram_memory_search', {}, callOf('a', ASSIGNED));
    members.delete(CONDUCTOR);
    for (const operation of operations) await expect(operation()).rejects.toEqual(refusedWith('memory_caller_unverified'));
    members.set(CONDUCTOR, scope);
    await enroll(false);
    for (const operation of operations) await expect(operation()).rejects.toEqual(refusedWith('memory_workspace_not_enrolled'));
    await enroll(true);
    await revokeIssuer();
    await expect(operations[0]!()).rejects.toEqual(refusedWith('authority_unverified'));
    await expect(operations[1]!()).rejects.toEqual(refusedWith('memory_session_unverified'));
    expect(requests).toHaveLength(1);
    expect(await service.port.status()).toMatchObject({ pendingOutboxUnits: 1 });
  });

  it('ingestRequiresASignedCaptureMandateOfThisWorkspace', async () => {
    const { port, service } = await open();
    const reader = mandateFor({ name: 'reader', rights: ['memory:read', 'memory:context:assemble'] });
    await expect(port.ingest(turn('a'), callOf('a'))).rejects.toEqual(refusedWith('memory_authority_absent'));
    for (const mandate of [reader, FOREIGN, { header: 'not-a-mandate' }]) {
      await expect(port.ingest(turn('a'), callOf('a', mandate))).rejects.toEqual(refusedWith('authority_unverified'));
    }
    await expect(port.ingest(turn('b'), callOf('a', AGENT)), 'a turn of another session').rejects.toEqual(refusedWith('invalid_schema'));
    expect(service.port.status()).toMatchObject({ pendingOutboxUnits: 0 });
    const receipt = await port.ingest(turn('a'), callOf('a', AGENT)) as Record<string, unknown>;
    // Degraded until the deployment has proven its remote once with refreshHealth.
    expect(receipt).toEqual({ commitId: expect.any(String), journalCursor: '1', citation: turn('a').citation,
      degraded: true, pendingOutboxUnits: 1 });
    expect(await port.ingest(turn('a'), callOf('a', AGENT))).toEqual(receipt);
    await service.port.refreshHealth();
    expect(await port.ingest(turn('a', 2), callOf('a', AGENT))).toMatchObject({ journalCursor: '2', degraded: false, pendingOutboxUnits: 1 });
  });

  it('ingestJournalsAPublishedSessionEventUnderTheVerifiedPrincipal', async () => {
    const { port, service } = await open();
    const event = sessionEvent({ session: 'a' });
    expect(await port.ingest(event as never, callOf('a', AGENT))).toMatchObject({ status: 'recorded', cursor: '1' });
    expect(await port.ingest(event as never, callOf('a', AGENT))).toMatchObject({ status: 'duplicate_exact' });
    expect(await service.callers.getSessionEntry(session('a'))).toEqual({ subjectRef: CONDUCTOR });
    await expect(port.ingest(event as never, callOf('b', AGENT))).rejects.toEqual(refusedWith('invalid_schema'));
  });

  it('toolCallsCarryTheResolvedSessionAndCaptureNeedsItsMandate', async () => {
    const { port, requests } = await open();
    expect(await port.callTool('engram_memory_search', { query: 'q' }, callOf('a'))).toEqual({ ok: true, probe: 'engram_memory_search' });
    expect(await port.callTool('engram_memory_capture', {}, callOf('a', ASSIGNED))).toMatchObject({ ok: true });
    expect(requests.map(({ tool, session: bound }) => [tool, bound.session_pseudo_id, bound.mandate_digest])).toEqual([
      ['engram_memory_search', session('a').sessionPseudoId, undefined],
      ['engram_memory_capture', session('a').sessionPseudoId, ASSIGNED.carrier.envelopeDigest]]);
    const assemble = mandateFor({ name: 'assemble', rights: ['memory:context:assemble'] });
    await expect(port.callTool('engram_memory_capture', {}, callOf('a'))).rejects.toEqual(refusedWith('memory_authority_absent'));
    await expect(port.callTool('engram_memory_capture', {}, callOf('a', assemble))).rejects.toEqual(refusedWith('authority_unverified'));
    await expect(port.callTool('engram_memory_purge', {}, callOf('a'))).rejects.toEqual(refusedWith('memory_tool_unknown'));
    const open_ = { ...callOf('a'), meta: { ...callOf('a').meta, 'sentropic.h2a.mandate': ASSIGNED.carrier } };
    await expect(port.callTool('engram_memory_search', {}, open_)).rejects.toEqual(refusedWith('memory_session_carrier_invalid'));
    await expect(port.callTool('engram_memory_search', {}, callOf('a', undefined, AbortSignal.abort()))).rejects.toThrow();
    expect(requests).toHaveLength(2);
  });

  it('centralRegistrationScopesTheServiceToTheVerifiedAttachment', async () => {
    const { adapter, registration, refusals } = await open();
    expect(adapter.contract).toBe('sentropic.h2a-memory-host/v1');
    expect(Object.keys(registration).sort()).toEqual(['builtin', 'entry', 'service']);
    expect([registration.entry.id, registration.entry.entryVersion]).toEqual([registration.builtin.providerId, registration.builtin.version]);
    const port = registration.service(OUTSIDER);
    expect(port).toMatchObject(POLICY);
    expect(Object.keys(port).sort()).toEqual(['callTool', 'hostScope', 'ingest', 'purposeRef', 'resolveSession', 'timeoutMs']);
    expect(Object.isFrozen(port)).toBe(true);
    expect(await port.resolveSession({ ...callOf('a'), principalRef: CONDUCTOR } as never), 'a call never names its principal').toBeNull();
    expect(refusals).toEqual([{ operation: 'resolveSession', principalRef: OUTSIDER, code: 'memory_caller_unverified' }]);
    for (const policy of [{ ...POLICY, hostScope: '' }, { ...POLICY, purposeRef: undefined }, { ...POLICY, timeoutMs: 0 }]) {
      expect(() => mesh.composeH2AMemoryRegistrationV1(adapter, policy as never)).toThrow(refusedWith('memory_host_policy_invalid'));
    }
  });

  it('adapterIsOpenedOnlyFromARegisteredAndGovernedHostBinding', async () => {
    const { service } = await open();
    const create = () => mesh.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF });
    await expect(create()).rejects.toEqual(refusedWith('memory_host_unbound'));
    const binding = { service, resolveMembership: () => null, resolveContext: () => { throw new Error('unused'); } };
    const unregister = mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => binding);
    cleanups.push(unregister);
    await expect(create(), 'no governed store, no adapter').rejects.toEqual(refusedWith('memory_host_unbound'));
    expect(() => mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, () => binding)).toThrow(refusedWith('memory_host_binding_conflict'));
    expect(() => mesh.registerH2AMemoryHostBindingV1('../host', () => binding)).toThrow(refusedWith('memory_host_binding_invalid'));
  });
});
