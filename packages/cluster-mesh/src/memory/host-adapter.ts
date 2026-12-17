// MEM-C1 round 2: the typed host adapter an h2a central consumes in its own
// process, from the package root. It adds no endpoint and owns no state: every
// operation resolves the membership of the verified principal, the closed
// session carrier, the durable enrollment and the signed authority again, and
// then calls the memory service of that one workspace.
//
// The root entry stays free of the optional peers, types included: the service
// and its governed builtin are described structurally here, and the package's
// own MemoryService satisfies that shape.
import {
  readH2AMandateCarrier, type VerifiedH2AMandateV1,
} from '../runtime/h2a-mandate-verifier.js';
import { H2A_MEMORY_REGISTRY_ENTRY, type H2AMemoryRegistryEntryV1 } from './host-entry.js';
import {
  H2A_SESSION_META_KEY, MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT, readSessionCallerFromMcpMeta, readSessionMandateHeader,
} from './session-binding.js';

export const H2A_MEMORY_HOST_CONTRACT = 'sentropic.h2a-memory-host/v1';

type Awaitable<T> = T | Promise<T>;
type Json = Readonly<Record<string, unknown>>;

/** The session a CLI presents: exactly these two keys, under `_meta["sentropic.h2a.session"]`. */
export interface H2AMemorySessionCarrierV1 {
  readonly sessionPseudoId: string;
  readonly derivedWorktreeId: string;
}
/** What travels with one call: the session carrier in `meta`, at most the mandate header in `headers`. */
export interface H2AMemoryCallV1 {
  readonly meta: Json;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}
/** A call made for the h2a principal the central authenticated; never read from the caller. */
export interface H2AMemoryHostCallV1 extends H2AMemoryCallV1 {
  readonly principalRef: string;
}
/** The session context binding of the platform, as it is written on the wire. */
export interface H2AMemorySessionBindingV1 {
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly derived_worktree_id: string;
  readonly session_pseudo_id: string;
  readonly role_ref?: string;
  readonly mandate_digest?: string;
  readonly reader_model_ref?: string;
  readonly reader_is_local: boolean;
  readonly reader_content_authorized: boolean;
  readonly content_policy_digest?: string;
}
export interface H2AMemoryResolvedSessionV1 {
  readonly binding: H2AMemorySessionBindingV1;
  readonly enrollment: { readonly workspace_id: string; readonly enrolled: boolean };
}
/** The builtin the central registers; its runtime belongs to the host, which closes it. */
export interface H2AMemoryBuiltinV1 {
  readonly providerId: string;
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly parameterSchema: { readonly properties: Json; readonly required?: readonly string[] };
  load(): Promise<unknown>;
  runtime(): { close(): Promise<void> } | undefined;
}

export interface H2AMemoryHostAdapterV1 {
  readonly contract: typeof H2A_MEMORY_HOST_CONTRACT;
  readonly entry: H2AMemoryRegistryEntryV1;
  readonly builtin: H2AMemoryBuiltinV1;
  /** The binding and enrollment of exactly this carrier, or null when the host refuses it. */
  resolveSession(carrier: H2AMemorySessionCarrierV1, call: H2AMemoryHostCallV1): Promise<H2AMemoryResolvedSessionV1 | null>;
  /** One `engram_memory_*` call, answered with its published envelope. */
  callTool(name: string, args: Json, call: H2AMemoryHostCallV1): Promise<Record<string, unknown>>;
  /** One session event or one cited turn, under a mandate that grants `memory:capture`. */
  ingest(input: Json, call: H2AMemoryHostCallV1): Promise<unknown>;
}

/** Approved deployment policy of the central, never taken from a caller. */
export interface H2AMemoryHostPolicyV1 {
  readonly hostScope: string;
  readonly purposeRef: string;
  readonly timeoutMs?: number;
}
export interface H2AMemoryServicePortV1 extends H2AMemoryHostPolicyV1 {
  resolveSession(call: H2AMemoryCallV1): Promise<H2AMemoryResolvedSessionV1 | null>;
  callTool(name: string, args: Json, call: H2AMemoryCallV1): Promise<Record<string, unknown>>;
  ingest(input: Json, call: H2AMemoryCallV1): Promise<unknown>;
}
export interface H2AMemoryRegistrationV1 {
  readonly entry: H2AMemoryRegistryEntryV1;
  readonly builtin: H2AMemoryBuiltinV1;
  /** The service of one verified attachment: the binder alone fixes its principal. */
  readonly service: (principalRef: string) => H2AMemoryServicePortV1;
}

type MandateHeader = { readonly present: false } | { readonly present: true; readonly value?: string };
type Authority = { readonly carrier: unknown };
export interface H2AMemoryToolContextRequestV1 {
  readonly principalRef: string;
  readonly tool: string;
  readonly args: Json;
  readonly session: H2AMemorySessionBindingV1;
  readonly signal: AbortSignal;
  /** The mandate of this call, verified for this workspace; absent when the call carried none. */
  readonly mandate?: VerifiedH2AMandateV1;
}
/** The part of `createMemoryService` the adapter drives. */
export interface H2AMemoryHostServiceV1 {
  readonly scope: { readonly tenantId: string; readonly workspaceId: string };
  readonly governed?: H2AMemoryBuiltinV1;
  resolveSession(input: { readonly principalRef: string; readonly meta: unknown; readonly header?: MandateHeader }):
    Promise<H2AMemoryResolvedSessionV1 | null>;
  authorize(authority: Authority, right: string): Promise<VerifiedH2AMandateV1>;
  ingest(input: unknown, authority: Authority, caller: { readonly principalRef: string; readonly session: H2AMemorySessionCarrierV1 }): Promise<unknown>;
  callTool(call: { readonly tool: string; readonly args: unknown; readonly signal: AbortSignal; readonly session: H2AMemorySessionBindingV1;
    resolveContext(): unknown }): Promise<Record<string, unknown>>;
}
export interface H2AMemoryHostRefusalEventV1 {
  readonly operation: 'resolveSession' | 'callTool' | 'ingest';
  readonly principalRef: string;
  readonly code: string;
}
/** What a deployment binds once, in the process of its central. */
export interface H2AMemoryHostBindingV1 {
  readonly service: H2AMemoryHostServiceV1;
  /** Authoritative membership of an h2a principal, read again for every operation. */
  resolveMembership(principalRef: string): Awaitable<{ readonly tenantId: string; readonly workspaceId: string } | null>;
  /** The trusted invocation context of one tool call, built by the deployment for this principal. */
  resolveContext(request: H2AMemoryToolContextRequestV1): unknown;
  /** Told of every coded refusal. It can add a trace, never lift a refusal. */
  readonly audit?: (event: H2AMemoryHostRefusalEventV1) => void;
}

export type H2AMemoryHostRefusalCode =
  | 'memory_session_carrier_invalid' | 'memory_caller_unverified' | 'memory_session_unverified' | 'memory_workspace_not_enrolled'
  | 'memory_authority_absent' | 'authority_unverified' | 'memory_tool_unknown'
  | 'memory_host_unbound' | 'memory_host_binding_conflict' | 'memory_host_binding_invalid' | 'memory_host_policy_invalid';
/** A permanent refusal of the host itself; the service's own refusals keep their type and code. */
export class H2AMemoryHostRefusalError extends Error {
  readonly retriable = false;
  constructor(readonly code: H2AMemoryHostRefusalCode, message: string) {
    super(message);
    this.name = 'H2AMemoryHostRefusalError';
  }
}
const refuse = (code: H2AMemoryHostRefusalCode, message: string): never => { throw new H2AMemoryHostRefusalError(code, message); };

const BINDING_REF = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const CAPTURE_TOOL = 'engram_memory_capture';
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

type OpenBinding = () => Awaitable<H2AMemoryHostBindingV1>;

/** `_meta` of one call: a record or a coded refusal, never a crash on a foreign payload. */
const readCallMeta = (call: H2AMemoryCallV1): Json => isRecord(call.meta)
  ? call.meta : refuse('memory_session_carrier_invalid', 'the call must carry the closed session carrier and nothing else');

/** One registry per process, not one per module instance: two installed copies of
 * this package are two module instances, and a module-state Map made each blind
 * to the other's registration. The slot is versioned; a slot that is not the
 * registry this package writes is refused, never overwritten and never trusted. */
interface HostBindingRegistry { readonly version: 1; readonly bindings: Map<string, OpenBinding>; }
const BINDING_REGISTRY = Symbol.for('sentropic.h2a-memory-host.host-bindings/v1');
const bindingRegistry = (): HostBindingRegistry => {
  const slots = globalThis as unknown as Record<symbol, unknown>;
  const slot = slots[BINDING_REGISTRY];
  if (isRecord(slot) && Object.getOwnPropertyDescriptor(slot, 'version')?.value === 1
    && Object.getOwnPropertyDescriptor(slot, 'bindings')?.value instanceof Map) {
    return slot as unknown as HostBindingRegistry;
  }
  if (slot !== undefined) {
    return refuse('memory_host_binding_invalid', 'the process-global memory host registry is not the versioned one this package writes');
  }
  const created: HostBindingRegistry = Object.freeze({ version: 1, bindings: new Map<string, OpenBinding>() });
  slots[BINDING_REGISTRY] = created;
  return created;
};

const registeredOpener = (bindings: HostBindingRegistry['bindings'], ref: string): OpenBinding | undefined => {
  if (!bindings.has(ref)) return undefined;
  const open = bindings.get(ref);
  return typeof open === 'function' ? open : refuse('memory_host_binding_invalid', 'the registered memory host opener is invalid');
};

/** Bind a memory host under the reference the central is configured with. Returns its removal. */
export const registerH2AMemoryHostBindingV1 = (hostBindingRef: string, open: OpenBinding): (() => void) => {
  if (typeof hostBindingRef !== 'string' || !BINDING_REF.test(hostBindingRef) || typeof open !== 'function') {
    refuse('memory_host_binding_invalid', 'a memory host binding needs a reference and an opener');
  }
  const { bindings } = bindingRegistry();
  if (registeredOpener(bindings, hostBindingRef)) refuse('memory_host_binding_conflict', 'a memory host is already bound under this reference');
  bindings.set(hostBindingRef, open);
  return () => { if (bindings.get(hostBindingRef) === open) bindings.delete(hostBindingRef); };
};

/** The verified caller of one operation, resolved again each time. */
const verifyCaller = async (host: H2AMemoryHostBindingV1, carrier: unknown, call: H2AMemoryHostCallV1, header?: MandateHeader) => {
  call.signal.throwIfAborted();
  const { service } = host;
  const session = readSessionCallerFromMcpMeta({ [H2A_SESSION_META_KEY]: carrier });
  // The closed `_meta`: a mandate or anything else beside the session is refused, never ignored.
  const meta = readCallMeta(call);
  if (session === undefined || Object.keys(meta).some((key) => key !== H2A_SESSION_META_KEY)) {
    return refuse('memory_session_carrier_invalid', 'the call must carry the closed session carrier and nothing else');
  }
  const { principalRef } = call;
  const member = isText(principalRef) ? await host.resolveMembership(principalRef) : null;
  if (member === null || member.tenantId !== service.scope.tenantId || member.workspaceId !== service.scope.workspaceId) {
    return refuse('memory_caller_unverified', 'the principal is not a member of this memory workspace');
  }
  const resolved = await service.resolveSession({ principalRef, meta: { [H2A_SESSION_META_KEY]: session }, ...(header === undefined ? {} : { header }) });
  return { session, resolved: resolved ?? refuse('memory_session_unverified', 'the session is bound to another caller, or its mandate is refused') };
};
const requireEnrolled = ({ enrollment }: H2AMemoryResolvedSessionV1): void => {
  if (!enrollment.enrolled) refuse('memory_workspace_not_enrolled', 'the workspace has not opted in to memory');
};
/** The mandate carrier of a header that is present; an undecodable one is an unverified authority. */
const readAuthority = (header: MandateHeader): Authority => {
  const read = header.present && header.value !== undefined ? readH2AMandateCarrier({ header: header.value }) : undefined;
  return read?.ok === true ? { carrier: read.carrier } : refuse('authority_unverified', 'the mandate header is not the base64url of a JCS envelope');
};

const createAdapter = (host: H2AMemoryHostBindingV1, builtin: H2AMemoryBuiltinV1): H2AMemoryHostAdapterV1 => {
  const { service } = host;
  const audited = async <T>(operation: H2AMemoryHostRefusalEventV1['operation'], call: H2AMemoryHostCallV1, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string') host.audit?.({ operation, principalRef: call.principalRef, code });
      throw error;
    }
  };
  return Object.freeze({
    contract: H2A_MEMORY_HOST_CONTRACT, entry: H2A_MEMORY_REGISTRY_ENTRY, builtin,
    resolveSession: async (carrier: H2AMemorySessionCarrierV1, call: H2AMemoryHostCallV1) => {
      try {
        const { resolved } = await audited('resolveSession', call, () => verifyCaller(host, carrier, call, readSessionMandateHeader(call.headers)));
        return { binding: resolved.binding, enrollment: { workspace_id: resolved.enrollment.workspace_id, enrolled: resolved.enrollment.enrolled } };
      } catch (error) {
        if (error instanceof H2AMemoryHostRefusalError) return null;
        throw error; // a storage fault is never an answer about the session
      }
    },
    callTool: (name: string, args: Json, call: H2AMemoryHostCallV1) => audited('callTool', call, async () => {
      if (!builtin.capabilities.includes(name)) refuse('memory_tool_unknown', 'the memory provider has no such tool');
      const header = readSessionMandateHeader(call.headers);
      if (name === CAPTURE_TOOL && !header.present) refuse('memory_authority_absent', 'a capture requires a signed memory:capture mandate');
      const { resolved } = await verifyCaller(host, readCallMeta(call)[H2A_SESSION_META_KEY], call, header);
      requireEnrolled(resolved);
      const mandate = header.present
        ? await service.authorize(readAuthority(header), name === CAPTURE_TOOL ? MEMORY_CAPTURE_RIGHT : MEMORY_CONTEXT_ASSEMBLE_RIGHT) : undefined;
      const request: H2AMemoryToolContextRequestV1 = { principalRef: call.principalRef, tool: name, args, session: resolved.binding, signal: call.signal,
        ...(mandate === undefined ? {} : { mandate }) };
      return service.callTool({ tool: name, args, signal: call.signal, session: resolved.binding, resolveContext: () => host.resolveContext(request) });
    }),
    ingest: (input: Json, call: H2AMemoryHostCallV1) => audited('ingest', call, async () => {
      // The session is resolved without the mandate: capture does not need memory:context:assemble.
      const { session, resolved } = await verifyCaller(host, readCallMeta(call)[H2A_SESSION_META_KEY], call);
      requireEnrolled(resolved);
      const header = readSessionMandateHeader(call.headers);
      if (!header.present) refuse('memory_authority_absent', 'an ingest requires a signed memory:capture mandate');
      call.signal.throwIfAborted();
      return service.ingest(input, readAuthority(header), { principalRef: call.principalRef, session });
    }),
  });
};

/** The adapter of the memory host bound under this reference. Nothing stands in for a host that is not bound. */
export const createH2AMemoryHostAdapterV1 = async (options: { readonly hostBindingRef: string }): Promise<H2AMemoryHostAdapterV1> => {
  const open = registeredOpener(bindingRegistry().bindings, options.hostBindingRef)
    ?? refuse('memory_host_unbound', 'no memory host is bound under this reference');
  const host = await open();
  const builtin = host.service.governed;
  const accepted = (builtin?.parameterSchema.properties.hostBindingRef as { readonly enum?: unknown } | undefined)?.enum;
  if (builtin === undefined || builtin.providerId !== H2A_MEMORY_REGISTRY_ENTRY.id || builtin.version !== H2A_MEMORY_REGISTRY_ENTRY.entryVersion
    || !Array.isArray(accepted) || !accepted.includes(options.hostBindingRef)) {
    return refuse('memory_host_unbound', 'the memory host composes no governed tools for this reference');
  }
  return createAdapter(host, builtin);
};

/** The carrier a port wrapper forwards. A `_meta` that is not a record carries none,
 * and the adapter then refuses that call by code instead of reading through it. */
const carrierOf = (call: H2AMemoryCallV1): H2AMemorySessionCarrierV1 | undefined =>
  isRecord(call.meta) ? call.meta[H2A_SESSION_META_KEY] as H2AMemorySessionCarrierV1 : undefined;

/** What the central registers: `service` hands each verified principal its own frozen port. */
export const composeH2AMemoryRegistrationV1 = (adapter: H2AMemoryHostAdapterV1, policy: H2AMemoryHostPolicyV1): H2AMemoryRegistrationV1 => {
  const { hostScope, purposeRef, timeoutMs } = policy;
  if (!isText(hostScope) || !isText(purposeRef) || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))) {
    refuse('memory_host_policy_invalid', 'the memory policy needs hostScope, purposeRef and, when set, a positive integer timeoutMs');
  }
  const approved = { hostScope, purposeRef, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return Object.freeze({
    entry: adapter.entry, builtin: adapter.builtin,
    service: (principalRef: string): H2AMemoryServicePortV1 => Object.freeze({
      ...approved,
      resolveSession: (call: H2AMemoryCallV1) =>
        adapter.resolveSession(carrierOf(call) as H2AMemorySessionCarrierV1, { ...call, principalRef }),
      callTool: (name: string, args: Json, call: H2AMemoryCallV1) => adapter.callTool(name, args, { ...call, principalRef }),
      ingest: (input: Json, call: H2AMemoryCallV1) => adapter.ingest(input, { ...call, principalRef }),
    }),
  });
};
