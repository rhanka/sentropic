import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { validateBinding } from '../src/memory/context-validation.js';
import { MEMORY_TOOLS, MemoryTrustedContextError, projectMemoryContext, validateMemoryProjection } from '../src/memory/index.js';
import { registerMcpWireTools, type McpWireRunner } from '../src/transport/bridge.js';
import { compileMcpToolSchemas } from '../src/transport/tool-schemas.js';
import { hostContext } from './memory/host-fixture.js';

const tools: Tool[] = [{
  name: 'probe',
  inputSchema: {
    type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
  },
}];
const limits = {
  maxSchemaBytes: 4096, maxSchemaDepth: 16, maxRequestBytes: 4096,
  maxArgumentBytes: 4096, maxArgumentDepth: 16, maxResultBytes: 4096, maxResultDepth: 16,
};

async function withWireClient(
  serverTransport: Transport, clientTransport: Transport, runner: McpWireRunner,
  exercise: (client: Client) => Promise<void>,
): Promise<void> {
  const server = new Server({ name: 'probe-host', version: '1' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'probe-client', version: '1' });
  registerMcpWireTools(server, tools, runner, {
    schemas: compileMcpToolSchemas(tools, limits), limits,
    formatFailure: () => ({ content: [], isError: true }),
  });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await exercise(client);
  } finally {
    await client.close();
    await server.close();
  }
}

it("BridgeKernel forwards params._meta['sentropic.h2a.mandate'] on stdio and HTTP and X-Sentropic-H2A-Mandate on HTTP through callContext", async () => {
  const run = vi.fn<McpWireRunner['run']>(async () => ({ content: [] }));
  const args = { query: 'fixture' };
  async function call(client: Client, meta?: Record<string, unknown>) {
    const result = await client.callTool({ name: 'probe', arguments: args, _meta: meta });
    expect(result).toEqual({ content: [] });
  }

  const stdioMeta = { 'sentropic.h2a.mandate': { id: 'stdio' }, 'example.trace': { parts: [1, 2] } };
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  // Both peers use the SDK's newline framing on opposite ends of the same two streams.
  await withWireClient(new StdioServerTransport(toServer, toClient), new StdioServerTransport(toClient, toServer),
    { run }, client => call(client, stdioMeta));

  const httpMeta = { 'sentropic.h2a.mandate': { id: 'http' }, 'example.trace': { parts: [3, 4] } };
  const headerName = 'X-Sentropic-H2A-Mandate';
  const pairedHeader = Buffer.from('{"id":"http"}').toString('base64url');
  const loneHeader = Buffer.from('{"id":"header-only"}').toString('base64url');
  const headers = new Headers({ 'X-Probe-Trace': 'transport-test' });
  const http = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true, sessionIdGenerator: () => 'probe-session',
  });
  const httpClient = new StreamableHTTPClientTransport(new URL('http://probe.test/mcp'), {
    requestInit: { headers },
    fetch: (url, init) => http.handleRequest(new Request(url, init)),
  });
  await withWireClient(http, httpClient, { run }, async client => {
    await call(client, httpMeta);
    headers.set(headerName, pairedHeader);
    await call(client, httpMeta);
    headers.set(headerName, loneHeader);
    await call(client);
  });

  expect(run).toHaveBeenCalledTimes(4);
  for (const [name, toolArgs, context] of run.mock.calls) {
    expect(name).toBe('probe');
    expect(toolArgs).toEqual(args);
    expect(context.signal).toBeInstanceOf(AbortSignal);
  }
  const [stdio, httpMetaOnly, httpBoth, httpHeaderOnly] = run.mock.calls.map(([, , context]) => context);
  expect.soft(stdio).toHaveProperty('meta', stdioMeta);
  expect.soft(stdio).not.toHaveProperty('headers');
  expect.soft(httpMetaOnly).toHaveProperty('meta', httpMeta);
  expect.soft(httpMetaOnly).not.toHaveProperty(['headers', headerName.toLowerCase()]);
  expect.soft(Object.keys(httpBoth)).toEqual(['signal']);
  expect.soft(httpBoth).toHaveProperty('meta', httpMeta);
  expect.soft(httpBoth).toHaveProperty(['headers', headerName.toLowerCase()], pairedHeader);
  expect.soft(httpBoth).toHaveProperty(['headers', 'x-probe-trace'], 'transport-test');
  expect.soft(httpHeaderOnly).toHaveProperty(['headers', headerName.toLowerCase()], loneHeader);
  expect.soft(httpHeaderOnly).not.toHaveProperty('meta');
});

const mandateClaim = 'h2a_context_mandate';
const mandate = {
  mandateId: 'mandate-1', instance: 'agent-1', role: 'AGENTS' as const, scope: 'scope-1',
  rights: ['memory:context:assemble'], envelopeDigest: `sha256:${'b'.repeat(64)}` as const,
  signatures: [{ by: 'issuer-1', alg: 'ed25519', value: 'fixture-signature' }],
};

function v2Host(claims: string[], bound?: typeof mandate, verified?: typeof mandate) {
  const ctx = hostContext();
  const memory = ctx.memory!;
  const principalClaims = { ...ctx.principal.claims, group: 'team-1', unbound: 'principal only' };
  return {
    ...ctx, memoryWireProfileId: 'sentropic.engram.memory-wire/v2' as const,
    principal: { ...ctx.principal, claims: {
      ...principalClaims, ...(claims.includes(mandateClaim) ? { [mandateClaim]: true } : {}),
    } },
    ...(verified === undefined ? {} : { h2aMandate: verified }),
    memory: { ...memory, binding: { ...memory.binding, claims, ...(bound === undefined ? {} : { h2a_mandate: bound }) } },
  };
}

it('the v2 projection carries the verified claims and the optional h2a_mandate', () => {
  const ordinary = ['tid', 'group', 'sub'];
  const withoutMandate = projectMemoryContext(v2Host(ordinary), 'purpose-1');
  expect(withoutMandate.verified_claims).toHaveProperty('claims', ordinary);
  expect(withoutMandate).not.toHaveProperty('h2a_mandate');

  const captureMandate = { ...mandate, rights: ['memory:capture'] };
  const captureHost = v2Host(ordinary, undefined, structuredClone(captureMandate));
  const captureProjection = projectMemoryContext(captureHost, 'purpose-1');
  expect(captureProjection.verified_claims).toHaveProperty('claims', ordinary);
  expect(captureProjection).not.toHaveProperty('h2a_mandate');
  expect(captureHost.h2aMandate).toStrictEqual(captureMandate);

  const claimed = [...ordinary, mandateClaim];
  const bound = structuredClone(mandate);
  const verified = structuredClone(mandate);
  const ctx = v2Host(claimed, bound, verified);
  const projection = projectMemoryContext(ctx, 'purpose-1');
  const expected = {
    ...withoutMandate, verified_claims: { ...withoutMandate.verified_claims, claims: [...claimed] },
    h2a_mandate: mandate,
  };
  expect(projection).toStrictEqual(expected);
  claimed.push('added-later');
  bound.rights.length = 0;
  verified.signatures[0].by = 'changed-later';
  expect(projection).toStrictEqual(expected);

  const withClaim = [...ordinary, mandateClaim];
  const wrongRight = { ...mandate, rights: ['memory:read'] };
  const extraKey = { ...mandate, unverified: true };
  const expired = { ...mandate, expiresAt: ctx.memory.now };
  const wrongAlgorithm = { ...mandate, signatures: [{ ...mandate.signatures[0], alg: 'rsa' }] };
  const principalOnly = v2Host(ordinary);
  Object.assign(principalOnly.principal.claims, { [mandateClaim]: true });
  const missingPrincipalClaim = v2Host(withClaim, mandate, mandate);
  Reflect.deleteProperty(missingPrincipalClaim.principal.claims, mandateClaim);
  for (const invalid of [
    v2Host(withClaim), v2Host(ordinary, mandate, mandate),
    v2Host(withClaim, mandate), v2Host(withClaim, undefined, mandate),
    v2Host(withClaim, mandate, { ...mandate, mandateId: 'different' }),
    v2Host(withClaim, wrongRight, wrongRight), v2Host(withClaim, extraKey, extraKey),
    principalOnly, missingPrincipalClaim, v2Host(ordinary, undefined, mandate),
    { ...v2Host(ordinary), memoryWireProfileId: 'sentropic.engram.memory-wire/v0' as never },
    v2Host(withClaim, expired, expired), v2Host(withClaim, wrongAlgorithm, wrongAlgorithm),
    v2Host(ordinary, undefined, { ...captureMandate, signatures: [] }),
    v2Host(ordinary, undefined, { ...captureMandate, rights: [] }),
  ]) {
    expect(() => projectMemoryContext(invalid, 'purpose-1')).toThrow(MemoryTrustedContextError);
  }
});

it('the requiredClaims of the six tools are unchanged, no tool requires h2a_context_mandate, and the v1 projection is unchanged key for key', () => {
  const names = ['engram_memory_search', 'engram_memory_get', 'engram_memory_capture',
    'engram_memory_request_admission', 'engram_memory_withdraw', 'engram_memory_forget'];
  expect(MEMORY_TOOLS.map(tool => [tool.name, tool.requiredClaims])).toStrictEqual(
    names.map(name => [name, ['sub', 'tid']]),
  );
  const ctx = hostContext();
  const digest = `sha256:${'a'.repeat(64)}` as const;
  const delegation = {
    delegator_principal_id: 'delegator-1', delegate_principal_id: 'user-1', delegation_receipt_digest: digest,
    verified_by_host_resolver: true, expires_at: '2026-10-18T00:01:00.000Z',
  };
  Object.assign(ctx.principal.claims, { group: 'team-1' });
  ctx.memory!.binding = { ...ctx.memory!.binding, claims: ['sub', 'tid', 'group'], delegation,
    neutral_context_ref: 'auth-1', idempotency_key: 'idempotency-key-1', elicitation_ref: 'elicitation-1' };
  const authorization = { credential: 'credential-1', context_ref: 'auth-1' };
  const expected = {
    agent_id: 'agent-1', purpose_ref: 'purpose-1', delegation,
    trusted_context: {
      principal_namespace: 'sentropic.principal', principal_id: 'user-1', tenant_id: 'tenant-1',
      store_id: 'store-1', connector_id: 'engram-memory', scope_ref: 'scope-1', mcp_client_id: 'client-1',
      session_id: 'session-1', correlation_id: 'corr-1', now_utc: '2026-10-18T00:00:00.000Z',
      deadline_ms: 30000, authorization_context: authorization, policy_epoch: '2',
    },
    neutral_authorization: authorization, neutral_scope_ref: 'scope-1',
    neutral_principal: { principal_namespace: 'sentropic.principal', principal_id: 'user-1', tenant_id: 'tenant-1' },
    verified_claims: { issuer: 'https://sent-tech.ca', sub: 'user-1', tid: 'tenant-1',
      claims_provenance_receipt: digest, tenant_membership_receipt: digest },
    lifecycle_binding: { deadline_at: '2026-10-18T00:00:30.000Z', cancellation_ref: 'cancel-1' },
    channel_binding: 'in_process_verified', transport_scopes: ['mcp:tools:invoke'],
    session_attachment: { mcp_client_id: 'client-1', logical_session_ref: 'session-1',
      transport_attachment_ref: 'attachment-1', connection_proof_digest: digest },
    routing_provenance: { publisher_id: 'sentropic.engram.memory', provider_id: 'sentropic.engram.memory',
      connector_id: 'engram-memory', connector_instance_ref: 'ci-1', selected_source_id: 'mcp:engram-memory',
      active_generation: '1', policy_epoch: '2' },
    envelope_bindings: { idempotency_key: 'idempotency-key-1', elicitation_ref: 'elicitation-1',
      audit_id: 'audit-host-1', correlation_ref: 'corr-1' },
  };
  for (const host of [ctx, { ...ctx, memoryWireProfileId: 'sentropic.engram.memory-wire/v1' as const }]) {
    const projection = projectMemoryContext(host, 'purpose-1');
    expect(projection).toStrictEqual(expected);
    expect(validateMemoryProjection(projection)).toEqual([]);
  }
});

it('compares the verified mandate fields by exact equality, so an NFC mandated scope is never normalized', () => {
  const claimed = ['sub', 'tid', mandateClaim];
  const binding = v2Host(claimed, structuredClone(mandate)).memory!.binding;
  const { now } = v2Host(claimed).memory!;
  expect(validateBinding(binding, binding.active_generation, binding.policy_epoch, now, true).failures).toEqual([]);

  // The binding's scope_ref is `scope-1`: an NFD respelling of the mandate scope is the same text to a
  // reader and different bytes to the exact-equality check, so the mandate no longer matches its binding.
  const accentedScope = 'scope-1é';
  const nfd = { ...mandate, scope: accentedScope.normalize('NFD') };
  expect(nfd.scope).not.toBe(accentedScope);
  const refused = v2Host(claimed, nfd, nfd);
  expect(() => projectMemoryContext(refused, 'purpose-1')).toThrow(MemoryTrustedContextError);
  expect(validateBinding(refused.memory!.binding, binding.active_generation, binding.policy_epoch, now, true).failures)
    .toContain('binding.h2a_mandate: invalid claim or mandate');
});
