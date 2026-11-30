import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import * as memory from '@sentropic/mcp-platform/memory';
import type { MemoryInvocationBindingV1, SessionContextBindingV1 } from '@sentropic/mcp-platform/memory';
import { registerMcpWireTools, type McpWireRunner } from '@sentropic/mcp-platform/transport/bridge';
import { compileMcpToolSchemas } from '@sentropic/mcp-platform/transport/tool-schemas';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { hostContext } from './memory/host-fixture.js';

const wireV2 = 'sentropic.engram.memory-wire/v2';
const purpose = 'purpose-1';
const unassigned = {
  tenant_id: 'tenant-1', workspace_id: 'workspace-1',
  derived_worktree_id: 'worktree-8', session_pseudo_id: 'seat-session-2',
  reader_is_local: false, reader_content_authorized: false,
} satisfies SessionContextBindingV1;
const assigned = {
  ...unassigned, role_ref: 'AGENTS', mandate_digest: `sha256:${'b'.repeat(64)}` as const,
  reader_model_ref: 'fixture:reader', reader_content_authorized: true,
  content_policy_digest: `sha256:${'c'.repeat(64)}` as const,
} satisfies SessionContextBindingV1;
const mandate = {
  mandateId: 'mandate-1', instance: 'agent-1', role: 'AGENTS', scope: 'scope-1',
  rights: ['memory:context:assemble'], envelopeDigest: assigned.mandate_digest,
  signatures: [{ by: 'issuer-1', alg: 'ed25519', value: 'fixture-signature' }],
} as const;

function host(sessionBinding?: SessionContextBindingV1) {
  const ctx = hostContext();
  const state = ctx.memory!;
  const binding: MemoryInvocationBindingV1 = {
    ...state.binding, workspace_id: unassigned.workspace_id,
    ...(sessionBinding === undefined ? {} : { session_binding: sessionBinding }),
  };
  return { ...ctx, workspaceRef: binding.workspace_id, memory: { ...state, binding } };
}

function projectV2(ctx: ReturnType<typeof host>) {
  return memory.projectMemoryContext({ ...ctx, memoryWireProfileId: wireV2 }, purpose);
}

describe('memory-session-binding-v2', () => {
  it('t1: MemoryInvocationBindingV1 and the v2 projection carry optional session_binding, closed, with every field of SessionContextBindingV1, and the v1 projection is unchanged', () => {
    const input = { ...assigned };
    const ctx = host(input);
    ctx.principal.claims.h2a_context_mandate = true;
    ctx.memory.binding = { ...ctx.memory.binding, claims: ['sub', 'tid', 'h2a_context_mandate'], h2a_mandate: mandate };
    const projected = memory.projectMemoryContext({ ...ctx, memoryWireProfileId: wireV2, h2aMandate: mandate }, purpose);
    expectTypeOf(projected.session_binding).toEqualTypeOf<SessionContextBindingV1 | undefined>();
    expectTypeOf<MemoryInvocationBindingV1['session_binding']>().toEqualTypeOf<SessionContextBindingV1 | undefined>();
    input.session_pseudo_id = 'later-session';
    expect(projected.session_binding).toStrictEqual(assigned);
    expect(projected.h2a_mandate).toStrictEqual(mandate);
    expect(memory.validateMemoryProjection(projected)).toEqual([]);

    const ordinary = projectV2(host());
    expect(ordinary).not.toHaveProperty('session_binding');
    expect(projectV2(host(unassigned))).toStrictEqual({ ...ordinary, session_binding: unassigned });
    const v1 = memory.projectMemoryContext(host(), purpose);
    expect(memory.projectMemoryContext({ ...host(), memoryWireProfileId: memory.MEMORY_WIRE_PROFILE_ID }, purpose)).toStrictEqual(v1);
    expect(Object.keys(v1).sort()).toEqual(['agent_id', 'purpose_ref', 'trusted_context', 'neutral_authorization',
      'neutral_scope_ref', 'neutral_principal', 'verified_claims', 'lifecycle_binding', 'channel_binding',
      'transport_scopes', 'session_attachment', 'routing_provenance', 'envelope_bindings'].sort());
    expect(v1.verified_claims).not.toHaveProperty('claims');
    expect(ordinary).toStrictEqual({ ...v1, verified_claims: { ...v1.verified_claims, claims: ['sub', 'tid'] } });
    expect(memory.validateMemoryProjection(v1)).toEqual([]);
    const v1WithSession = { ...v1, session_binding: unassigned };
    expect(memory.validateMemoryProjection(v1WithSession)).not.toEqual([]);

    const missingRequired = Object.keys(unassigned).map(key => {
      const missing = { ...assigned };
      Reflect.deleteProperty(missing, key);
      return missing;
    });
    for (const invalid of [
      null, [], ...missingRequired, { ...assigned, extra: true }, { ...assigned, [Symbol('extra')]: true },
      { ...assigned, tenant_id: '' }, { ...assigned, workspace_id: null }, { ...assigned, derived_worktree_id: 1 },
      { ...assigned, session_pseudo_id: '' }, { ...assigned, role_ref: false }, { ...assigned, mandate_digest: 'wrong' },
      { ...assigned, reader_model_ref: null }, { ...assigned, reader_is_local: 1 },
      { ...assigned, reader_content_authorized: 'true' }, { ...assigned, content_policy_digest: 'wrong' },
    ]) {
      const malformed = host();
      Object.assign(malformed.memory.binding, { session_binding: invalid });
      expect(() => projectV2(malformed)).toThrow(memory.MemoryTrustedContextError);
      const received = { ...ordinary, session_binding: invalid };
      expect(memory.validateMemoryProjection(received)).not.toEqual([]);
    }
  });

  it('t2: callContext.meta reaches the host whole, and the platform reads none of the three h2a carriers and imports no engram or cluster-mesh module', async () => {
    const meta = {
      'sentropic.h2a.mandate': { opaque: ['mandate'] }, 'sentropic.h2a.session': { opaque: ['session'] },
      'sentropic.h2a.launch': { opaque: ['launch'] }, 'other.trace': { nested: [false, 7, null] },
    };
    const tools: Tool[] = [{ name: 'probe', inputSchema: { type: 'object', additionalProperties: false } }];
    const limits = { maxSchemaBytes: 4096, maxSchemaDepth: 16, maxRequestBytes: 4096,
      maxArgumentBytes: 4096, maxArgumentDepth: 16, maxResultBytes: 4096, maxResultDepth: 16 };
    const run = vi.fn<McpWireRunner['run']>(async () => ({ content: [] }));
    const server = new Server({ name: 'host', version: '1' }, { capabilities: { tools: {} } });
    const client = new Client({ name: 'caller', version: '1' });
    registerMcpWireTools(server, tools, { run }, {
      schemas: compileMcpToolSchemas(tools, limits), limits, formatFailure: () => ({ content: [], isError: true }),
    });
    const [caller, receiver] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(receiver);
      await client.connect(caller);
      expect(await client.callTool({ name: 'probe', arguments: {}, _meta: meta })).toEqual({ content: [] });
      expect(run).toHaveBeenCalledTimes(1);
      const [, args, callContext] = run.mock.calls[0];
      expect(args).toEqual({});
      expect(callContext.meta).toStrictEqual(meta);
    } finally {
      await client.close();
      await server.close();
    }

    const src = new URL('../src/', import.meta.url);
    for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts'))) {
      const code = readFileSync(new URL(file, src), 'utf8');
      expect(code, file).not.toMatch(/(?:sentropic\.h2a\.|x-sentropic-h2a-)(?:mandate|session|launch)\b/i);
      const imports = ts.preProcessFile(code, true, true).importedFiles.map(ref => ref.fileName);
      expect(imports.filter(path => /(?:^|\/)(?:engram(?:-[^/]+)?|cluster-mesh)(?:\/|$)/.test(path)), file).toEqual([]);
    }
  });

  it('t3: the requiredClaims of the six tools are unchanged', () => {
    const names = ['engram_memory_search', 'engram_memory_get', 'engram_memory_capture',
      'engram_memory_request_admission', 'engram_memory_withdraw', 'engram_memory_forget'];
    expect(memory.MEMORY_TOOLS.map(tool => [tool.name, tool.requiredClaims])).toStrictEqual(
      names.map(name => [name, ['sub', 'tid']]),
    );
  });

  it('t4: the v2 wire and tool-schema profile ids are exported beside the v1 ones', () => {
    expect(memory.MEMORY_WIRE_PROFILE_ID).toBe('sentropic.engram.memory-wire/v1');
    expect(memory.MEMORY_TOOLS_PROFILE_ID).toBe('sentropic.engram.memory-tools/2020-12-v1');
    expect(memory).toHaveProperty('MEMORY_WIRE_PROFILE_ID_V2', wireV2);
    expect(memory).toHaveProperty('MEMORY_TOOLS_PROFILE_ID_V2', 'sentropic.engram.memory-tools/2020-12-v2');
  });

  it("t5: the package is a 0.4.x version that the broker's ^0.4.0 range admits", () => {
    const platform = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const broker = JSON.parse(readFileSync(new URL('../../mcp-broker/package.json', import.meta.url), 'utf8'));
    const range = broker.dependencies['@sentropic/mcp-platform'];
    expect(platform.version).toMatch(/^0\.4\.(0|[1-9]\d*)$/);
    expect(range).toMatch(/^\^0\.4\.(0|[1-9]\d*)$/);
    // Within ^0.4.x the patch is the inclusive lower bound. Row 17b advances that floor.
    expect(Number(platform.version.split('.')[2])).toBeGreaterThanOrEqual(Number(range.split('.')[2]));
  });
});
