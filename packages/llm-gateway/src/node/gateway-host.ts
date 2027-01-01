import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { GatewaySessionError, GatewaySessionService } from '../session-service.js';
import { GatewayStateError } from '../ports/gateway-state.js';
import { createGatewayRouter } from '../router/index.js';
import { ControlServer } from './control-server.js';
import { startControlSocket } from './control-socket.js';
import { FileGatewayStateStore } from './gateway-state-store.js';
import { FileCaptureVault } from './file-capture-vault.js';
import { createNodeGatewayServer, closeNodeServer, listenNodeServer } from './http-server.js';
import { createLoopbackSessionMintHandler } from './bootstrap-session-mint.js';
import { createSessionAuth } from './session-auth.js';
import { createGatewayRouteAffinityStore } from './route-affinity-store.js';
import { freezeLaunchRoutingContract, launchTargets } from '@sentropic/llm-mesh';
import { GatewayError } from '../router/errors.js';
import type { GatewayHostHandle, HostReadiness, StartGatewayHostOptions } from './host-types.js';
export { resolveGatewayStateDir } from './state-directory.js';
export type { GatewayHostHandle, HostReadiness, MeshBinding, StartGatewayHostOptions } from './host-types.js';

/** One durable issuer/router/control implementation for every Node consumer. */
export const startGatewayHost = async (options: StartGatewayHostOptions): Promise<GatewayHostHandle> => {
  const { stateDir, mesh } = options;
  const ownerScopeRef = mesh.ownerScopeRef;
  if (!isAbsolute(stateDir) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(ownerScopeRef)
    || !['127.0.0.1', '::1', 'localhost'].includes(options.listen.host) || process.platform === 'win32') {
    throw new GatewayStateError('private gateway host binding is unavailable', 'STORE-FAILED');
  }
  const socket = options.controlSocket ?? join(stateDir, 'control.sock');
  if (!isAbsolute(socket) || dirname(resolve(socket)) !== resolve(stateDir)) throw new GatewayStateError('controlSocket must be inside stateDir', 'STORE-FAILED');
  const store = new FileGatewayStateStore({ stateDir, keyring: mesh.keyring });
  const releaseWriter = await store.claimWriter();
  const service = new GatewaySessionService(store);
  let changingAccounts: Promise<unknown> | undefined;
  let controlRequests = 0, lastActivity = Date.now();
  let draining = false; let stopped = false; let recovered = false; let controlReady = false;
  let server: Server | undefined; let active = 0; let drained: (() => void) | undefined; let drainPromise: Promise<void> | undefined;
  const readiness = async (forAccountChange = false): Promise<HostReadiness> => {
    let keyring = false; let state = false;
    if (!stopped) {
      try { await mesh.unlockKeyring(); keyring = true; } catch { /* locked */ }
      try {
        await store.load();
        if (!recovered) { await service.reconcilePending(); recovered = true; }
        state = true;
      } catch { /* Static not-ready; corrupt state is never replaced. */ }
    }
    const checks = { keyring, state, control: controlReady && !stopped, dataPlane: Boolean(server?.listening) && !draining && (forAccountChange || !changingAccounts) };
    return { ready: Object.values(checks).every(Boolean), checks };
  };
  const requireReady = async (forAccountChange = false) => {
    if (!(await readiness(forAccountChange)).ready) throw new GatewayStateError('gateway host not ready', 'STORE-FAILED');
  };
  const controlToken = randomBytes(32).toString('base64url');
  const beforeAcquire = async (input: Record<string, unknown>) => {
    await requireReady();
    const contract = freezeLaunchRoutingContract(input.routingContract);
    await mesh.authorizeRoutingContract?.(contract);
  };
  const captureVault = new FileCaptureVault({
    stateDir, keyring: mesh.keyring, captureEnabled: options.captureEnabled === true,
    ...(options.captureRetention ? { retention: options.captureRetention } : {}),
    ...(options.captureQuotaBytes !== undefined ? { quotaBytes: options.captureQuotaBytes } : {}),
  });
  const stageId = options.stageId ?? 'wkst:local';
  const accountControl = mesh.accounts;
  async function changeAccount<T>(work: () => Promise<T>): Promise<T> {
    const busy = () => Object.assign(new Error('Gateway has an active request'), { code: 'CONTROL-BUSY' });
    if (active || changingAccounts) throw busy();
    const pending = requireReady(true).then(() => {
      if (active) throw busy();
      return work();
    });
    changingAccounts = pending;
    try { return await pending; }
    finally { changingAccounts = undefined; }
  }
  const accounts = accountControl && {
    async listAccounts() {
      if (draining) throw new GatewayStateError('gateway host not ready', 'STORE-FAILED');
      await changingAccounts?.catch(() => undefined);
      const listed = await accountControl.listAccounts();
      if (draining) throw new GatewayStateError('gateway host not ready', 'STORE-FAILED');
      return listed;
    },
    importMistralKey: (key: string, expiresAt?: string) => changeAccount(() => accountControl.importMistralKey(key, expiresAt)),
    ...(accountControl.removeMistralKey && { removeMistralKey: () => changeAccount(() => accountControl.removeMistralKey!()) }),
  };
  const control = new ControlServer({ service, ownerScopeRef, controlToken, beforeAcquire, captureVault, accounts });
  const loopbackSessionMint = options.enableLoopbackHttpSessionMint
    ? createLoopbackSessionMintHandler({
      service, ownerScopeRef, bootstrapSecret: options.bootstrapSecret ?? '', beforeAcquire,
      ...(options.bootstrapNow ? { now: options.bootstrapNow } : {}),
      ...(options.bootstrapMaxNonces !== undefined ? { maxNonces: options.bootstrapMaxNonces } : {}),
    })
    : undefined;
  const stageRewrite = options.stageRewrite ?? mesh.gateway.stageRewrite;
  let closeControl: (() => Promise<void>) | undefined;
  let endpoint = '';
  try {
    await options.prepareHost?.();
    const router = createGatewayRouter({ ...mesh.gateway,
      routePlanner: mesh.createRoutePlanner({ affinityStore: createGatewayRouteAffinityStore(store) }),
      routeInput: (input) => {
        const contract = input.cost.launchRoutingContract!;
        const effort = input.canonical.request.reasoning?.effort;
        if (effort && ((contract.effortPolicy.allowedEfforts && !contract.effortPolicy.allowedEfforts.includes(effort))
          || launchTargets(contract, input.request.model)?.some((target) => target.effort && target.effort !== effort))) {
          throw new GatewayError('bad-request', 'session policy cannot preserve reasoning effort', undefined, undefined, 'unsupported_parameter', 'reasoning.effort');
        }
        return { ...mesh.gateway.routeInput?.(input),
        workspaceId: input.cost.workspaceId, affinityKey: input.cost.gatewayClientSessionRef,
        launchRoutingContract: contract };
      },
      config: { ...mesh.gateway.config, callerAuth: createSessionAuth({ service, ownerScopeRef,
        ready: async () => (await readiness()).ready, resolveOwner: (caller, context) => mesh.resolveOwner(caller, context) }) },
      ...(stageRewrite ? { stageRewrite } : {}),
      ...(options.guard ? { guard: options.guard } : {}),
      captureEnabled: options.captureEnabled === true,
      ...(options.captureEnabled === true ? {
        onCapture: async (rec) => { await captureVault.writeTurnCapture({ ...rec, stageId }); },
      } : {}),
      readiness: { isReady: async () => (await readiness()).ready },
      requestAudit: { admit: async ({ cost, requestId, model, originModel, stageRewrites, guardVerdict }) => {
        const receipt = await service.recordAttempt({
          ownerScopeRef, sessionRef: cost.gatewaySessionRef!, requestId, model,
          ...(originModel ? { originModel } : {}),
          ...(stageRewrites ? { stageRewrites } : {}),
          ...(guardVerdict ? { guardVerdict } : {}),
        }).catch((error: unknown) => {
          // A session can expire or be pruned between authentication and admission.
          if (error instanceof GatewaySessionError && (error.code === 'EXPIRED' || error.code === 'NOT-FOUND')) {
            throw new GatewayError('caller-auth-failed', 'session key refused');
          }
          throw error;
        });
        return { receiptId: receipt.receiptId };
      }, beginAttempt: async ({ cost, attemptRef, diagnostic }) => {
        await service.appendAttempt({ ownerScopeRef, receiptId: cost.gatewayReceiptId!, attempt: {
          attemptRef, candidateRef: diagnostic.candidateRef, diagnosticAccountRef: diagnostic.diagnosticAccountRef,
          selectedProviderId: diagnostic.actualProviderId, selectedModel: diagnostic.actualModelId,
          selectedTransport: diagnostic.actualTransportProviderId, outcome: 'pending', usage: null,
          observedServedModel: null, modelEvidence: 'selection-only' } });
      }, refuse: async (receiptId, detail) => {
        const current = await service.readReceipt({ ownerScopeRef, receiptId });
        if (current.settlement === 'pending') {
          await service.settleReceipt({
            ownerScopeRef, receiptId, outcome: 'error',
            ...(detail?.integrity ? { integrity: detail.integrity } : {}),
          });
        }
      } },
      routeMetering: { settleRoute: async (context) => {
        await mesh.gateway.routeMetering.settleRoute(context);
        if (context.cost.gatewayReceiptId) await service.settleReceipt({ ownerScopeRef,
          receiptId: context.cost.gatewayReceiptId, attempts: context.attempts,
          outcome: context.outcome === 'success' ? 'stop' : context.outcome === 'cancelled' ? 'cancelled' : 'error' });
      } },
    });
    server = createNodeGatewayServer((request) => router.fetch(request), () => endpoint, (delta) => {
      lastActivity = Date.now();
      active += delta; if (active === 0) { drained?.(); drained = undefined; }
    }, loopbackSessionMint);
    closeControl = await startControlSocket(socket, control, controlToken, (delta) => {
      lastActivity = Date.now();
      controlRequests += delta;
    });
    controlReady = true;
    endpoint = await listenNodeServer(server, options.listen);
    await readiness();
    return { endpoint, controlSocket: socket, readiness,
      isIdleSince: (since) => active === 0 && controlRequests === 0 && lastActivity <= since,
      drain: async () => { draining = true; if (active > 0) await (drainPromise ??= new Promise<void>((resolve) => { drained = resolve; })); },
      stop: async () => {
        if (stopped) return; stopped = true; draining = true;
        try {
          server!.closeAllConnections();
          await Promise.all([closeControl!(), closeNodeServer(server!)]);
          await service.reconcilePending();
        } finally { await releaseWriter(); }
      },
    };
  } catch (error) {
    try { if (server?.listening) await closeNodeServer(server); await closeControl?.(); }
    finally { await releaseWriter(); }
    throw error;
  }
};
