// MEM-C1 round 2: the h2a central as a consumer of the published host adapter.
// Everything comes from the package root, exactly as an installed h2a loads it:
// the deployment registers its binding, the central asks for the adapter by its
// reference and composes `{ entry, builtin, service }` with its own policy.
import * as mesh from '../../src/index.js';
import type { EngramMemoryBuiltin } from '../../src/integrations/mcp/memory.js';
import type { MemoryService } from '../../src/compose/memory.js';
import { WORKSPACE, scope, session } from './closing-host.js';

export const HOST_BINDING_REF = 'host-memory';
export const POLICY = { hostScope: 'host-demo', purposeRef: 'purpose-memory', timeoutMs: 5_000 };
/** Verified h2a principals: two members of the workspace, one of another workspace. */
export const CONDUCTOR = 'claude:conductor';
export const OTHER = 'claude:other';
export const OUTSIDER = 'claude:outsider';

export const openCentral = async (
  service: mesh.H2AMemoryHostBindingV1['service'], resolveContext: mesh.H2AMemoryHostBindingV1['resolveContext'],
) => {
  const members = new Map<string, { tenantId: string; workspaceId: string }>([
    [CONDUCTOR, scope], [OTHER, scope], [OUTSIDER, { ...scope, workspaceId: `${WORKSPACE}-elsewhere` }],
  ]);
  const refusals: mesh.H2AMemoryHostRefusalEventV1[] = [];
  const unregister = mesh.registerH2AMemoryHostBindingV1(HOST_BINDING_REF, async () => ({
    service, resolveContext, resolveMembership: async (principalRef) => members.get(principalRef) ?? null,
    audit: (event) => { refusals.push(event); },
  }));
  try {
    const adapter = await mesh.createH2AMemoryHostAdapterV1({ hostBindingRef: HOST_BINDING_REF });
    return { adapter, members, refusals, registration: mesh.composeH2AMemoryRegistrationV1(adapter, POLICY) };
  } finally {
    unregister();
  }
};

/** One call as the central carries it: the closed caller record and, at most, the signed mandate. */
export const callOf = (name: string, mandate?: { readonly header: string }, signal = new AbortController().signal) => ({
  meta: { 'sentropic.h2a.session': session(name) },
  headers: mandate === undefined ? {} : { 'X-Sentropic-H2A-Mandate': mandate.header },
  signal,
});

const TOOLS = ['search', 'get', 'capture', 'request_admission', 'withdraw', 'forget'].map((name) => `engram_memory_${name}`);
export type ToolRequest = Parameters<MemoryService['callTool']>[0];

/** The durable service with a probe in place of the governed tools, which need PostgreSQL. */
export const withToolProbe = (service: MemoryService) => {
  const requests: ToolRequest[] = [];
  const governed = {
    providerId: 'sentropic.engram.memory', version: '1.0.0', capabilities: TOOLS, runtime: () => undefined,
    parameterSchema: { properties: { mode: { type: 'string', enum: ['embedded-local'] },
      hostBindingRef: { type: 'string', enum: [HOST_BINDING_REF] } }, required: ['mode', 'hostBindingRef'] },
    load: async () => { throw new Error('the probe holds no governed store'); },
  } as unknown as EngramMemoryBuiltin;
  const callTool: MemoryService['callTool'] = async (request) => { requests.push(request); return { ok: true, probe: request.tool }; };
  return { requests, service: { ...service, governed, callTool } };
};
