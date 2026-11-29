import { projectMemoryContext, type StpConnectorContext } from '@sentropic/mcp-platform/memory';
import { expect, it, vi } from 'vitest';
import { McpProviderBroker } from '../src/index.js';
import { CompiledMemoryDispatch } from '../src/memory/index.js';
import { makeCtx, makeMemoryAdapter, makePlan } from './memory/fixtures.js';

const purposeRef = 'purpose-1';
const mandate = {
  mandateId: 'mandate-1', instance: 'agent-1', role: 'AGENTS', scope: 'scope-1',
  rights: ['memory:context:assemble'], envelopeDigest: `sha256:${'b'.repeat(64)}`,
  signatures: [{ by: 'issuer-1', alg: 'ed25519', value: 'fixture-signature' }],
} as const;
const boundClaims = ['tid', 'group', 'sub', 'h2a_context_mandate'];

function v2Host(verifiedMandate?: typeof mandate): StpConnectorContext {
  const ctx = makeCtx({ memoryWireProfileId: 'sentropic.engram.memory-wire/v2' });
  if (!verifiedMandate) return ctx;
  const memory = ctx.memory!;
  return {
    ...ctx,
    principal: {
      ...ctx.principal,
      claims: { ...ctx.principal.claims, group: 'team-1', h2a_context_mandate: true, principal_only: true },
    },
    h2aMandate: structuredClone(verifiedMandate),
    memory: {
      ...memory,
      binding: { ...memory.binding, claims: [...boundClaims], h2a_mandate: structuredClone(verifiedMandate) },
    },
  };
}

function setup() {
  const adapter = makeMemoryAdapter();
  const provider = vi.spyOn(adapter, 'invokeTool');
  const broker = new McpProviderBroker({
    plan: makePlan(), adapters: [adapter], sourceId: 'mcp:engram-memory', generation: '1',
  });
  const search = (ctx: StpConnectorContext) => broker.invoke(
    adapter.connectorId, 'engram_memory_search', { query: 'fixture', purpose_ref: purposeRef }, { ctx, purposeRef },
  );
  return { search, provider };
}

async function expectForwarded(ctx: StpConnectorContext) {
  const { search, provider } = setup();
  const expected = projectMemoryContext(ctx, purposeRef);
  expect((await search(ctx)).ok).toBe(true);
  expect(provider).toHaveBeenCalledTimes(1);
  const delivered = provider.mock.calls[0][0].memoryContext;
  expect(delivered, 'provider received a different projection').toStrictEqual(expected);
  return delivered;
}

// GUARD on the row 15b parent.
it('compiled dispatch passes the v2 projection on unchanged and authorizes on sub and tid only', async () => {
  const ordinary = await expectForwarded(v2Host());
  expect(ordinary?.verified_claims).toHaveProperty('claims', ['sub', 'tid']);
  expect(ordinary).not.toHaveProperty('h2a_mandate');

  const withMandate = await expectForwarded(v2Host(mandate));
  expect(withMandate?.verified_claims).toHaveProperty('claims', boundClaims);
  expect(withMandate).toHaveProperty('h2a_mandate', mandate);

  for (const claim of ['sub', 'tid']) {
    const { search, provider } = setup();
    const ctx = v2Host(mandate);
    delete ctx.principal.claims[claim];
    expect(await search(ctx), `missing ${claim}`).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
    expect(provider).not.toHaveBeenCalled();
  }
});

it('detects compiled dispatch dropping the verified mandate', async () => {
  const dispatch = CompiledMemoryDispatch.prototype;
  const select = dispatch.select;
  const mutant = vi.spyOn(dispatch, 'select').mockImplementationOnce(function (this: CompiledMemoryDispatch, input) {
    const selected = select.call(this, input);
    Reflect.deleteProperty(selected.projection, 'h2a_mandate');
    return selected;
  });
  try {
    await expect(expectForwarded(v2Host(mandate))).rejects.toThrow('provider received a different projection');
  } finally {
    mutant.mockRestore();
  }
});
