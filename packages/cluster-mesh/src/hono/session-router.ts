import { idempotencyKey } from '@sentropic/contracts';
import { Hono, type MiddlewareHandler } from 'hono';
import type {
  ActuationRequest,
  RelaunchLaunchContext,
  SessionControlIntent,
} from '../runtime/registration.js';
import type { ClusterMeshHonoNamespaceModule } from './plugin.js';
import type {
  DeviceRouteHandlers,
  SessionControlPorts,
  SessionPathProjection,
  SessionRouteHandlers,
  SessionTurnRoutePorts,
} from './session-contracts.js';
import { mountSessionTurnRoutes } from '../sessions/turn-stream.js';
import type { CustodyInvocationContextRequest } from '../runtime/custody-types.js';
import { CustodyTokenRejectedError } from '../runtime/custody-invocation-verifier.js';

const path = (base: string, suffix = ''): string =>
  suffix ? `${base === '/' ? '' : base}${suffix}` : base;

type SessionControlAction = 'drive' | 'wake' | 'relaunch';

type WireSessionControlIntent = SessionControlIntent & { readonly custodyToken?: string };

type ParsedControlIntent =
  | { readonly action: 'drive' | 'wake'; readonly intent: WireSessionControlIntent }
  | {
      readonly action: 'relaunch';
      readonly intent: WireSessionControlIntent & { readonly launchContext: RelaunchLaunchContext };
    };

const hasOnlyAllowedKeys = (value: object, allowed: readonly string[]): boolean =>
  Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.includes(key));

const parseLaunchContext = (value: unknown): RelaunchLaunchContext | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!hasOnlyAllowedKeys(value, ['gateway']) || !Object.hasOwn(value, 'gateway')) return null;
  const gateway = (value as { readonly gateway?: unknown }).gateway;
  return typeof gateway === 'boolean' ? { gateway } : null;
};

const parseIntent = (value: unknown, action: SessionControlAction): ParsedControlIntent | null => {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  if (Array.isArray(body) || !hasOnlyAllowedKeys(body, [
    'commandRef', 'targetRegistrationId', 'idempotencyKey', 'custodyToken', 'launchContext',
  ])) return null;
  if (
    typeof body.commandRef !== 'string' || !body.commandRef
    || typeof body.targetRegistrationId !== 'string' || !body.targetRegistrationId
    || typeof body.idempotencyKey !== 'string' || !body.idempotencyKey
    || (body.custodyToken !== undefined
      && (typeof body.custodyToken !== 'string' || !body.custodyToken))
  ) return null;
  const intent: WireSessionControlIntent = {
    commandRef: body.commandRef,
    targetRegistrationId: body.targetRegistrationId,
    idempotencyKey: body.idempotencyKey,
    ...(body.custodyToken === undefined ? {} : { custodyToken: body.custodyToken }),
  };
  const hasLaunchContext = Object.hasOwn(body, 'launchContext');
  if (action !== 'relaunch') {
    if (hasLaunchContext) return null;
    return { action, intent };
  }
  const launchContext = hasLaunchContext
    ? parseLaunchContext(body.launchContext)
    : { gateway: false };
  if (!launchContext) return null;
  return { action, intent: { ...intent, launchContext } };
};

export const isValidSessionControlIntent = (
  value: unknown,
  action: SessionControlAction = 'relaunch',
): boolean => parseIntent(value, action) !== null;

/**
 * The composition-root MUST mount the session module such that `[mount-prefix] +
 * projection.control` resolves EXACTLY `/auth/session/control`, matching the fixed
 * `CliSessionDelegatePort` template `/auth/session/control/:action`. A CLI delegation
 * reaches the actuator only through this verified session control (the PDP gate), never
 * directly. This repository mounts the module at `/api/v1/auth/session/control`; the
 * remaining source gap is the h2a client base URL including `/api/v1`, not this mount.
 * Wire identity is preserved: CLI `commandId` == session body `commandRef` == evidence
 * `invocationId` == store `commandId`.
 */
export function createSessionNamespaceModule(input: {
  readonly handlers: SessionRouteHandlers;
  readonly devices: DeviceRouteHandlers;
  readonly projection: SessionPathProjection;
  readonly control: SessionControlPorts;
  readonly turns?: SessionTurnRoutePorts | null;
  readonly enabled?: boolean;
}): ClusterMeshHonoNamespaceModule {
  return {
    namespace: '/session',
    enabled: input.enabled ?? true,
    createRouter(ports) {
      const router = new Hono();
      const ensureAuthor: MiddlewareHandler = async (c, next) => {
        const author = await input.control.author.ensureAuthor();
        if (!author.ok) return c.json({ error: author.reason }, 503);
        return next();
      };
      router.get(path(input.projection.session), ensureAuthor, input.handlers.current);
      router.post(path(input.projection.session, '/refresh'), ensureAuthor, input.handlers.refresh);
      router.post(path(input.projection.session, '/extension-token'), ensureAuthor, input.handlers.extensionToken);
      router.delete(path(input.projection.session), ensureAuthor, input.handlers.logout);
      router.delete(path(input.projection.session, '/all'), ensureAuthor, input.handlers.logoutAll);
      router.get(path(input.projection.session, '/list'), ensureAuthor, input.handlers.list);
      router.post(path(input.projection.device, '/code'), ensureAuthor, input.devices.issue);
      router.post(path(input.projection.device, '/poll'), ensureAuthor, input.devices.poll);
      router.post(path(input.projection.device, '/approve'), ensureAuthor, input.devices.approve);
      if (input.turns !== undefined) mountSessionTurnRoutes(router, input.turns, ensureAuthor, input.control.runtime.generation.generationId);

      for (const action of ['drive', 'wake', 'relaunch'] as const) {
        router.post(path(input.projection.control, `/${action}`), ensureAuthor, async (c) => {
          const parsed = parseIntent(await c.req.json().catch(() => null), action);
          if (!parsed) return c.json({ error: 'invalid_control_intent' }, 400);
          const { intent } = parsed;
          let context;
          try {
            const contextRequest: CustodyInvocationContextRequest = {
              invocationId: intent.commandRef,
              correlationId: c.req.header('x-correlation-id') ?? intent.commandRef,
              generationId: input.control.runtime.generation.generationId,
              method: c.req.method,
              path: c.req.path,
              targetRegistrationId: intent.targetRegistrationId,
              idempotencyKey: intent.idempotencyKey,
              receiptStages: ['transported', 'verified', 'acted'],
              authorizationEvidenceRef: c.req.header('x-cluster-mesh-evidence'),
              custodyToken: intent.custodyToken,
              custodyAction: action,
            };
            context = await ports.context.verify(contextRequest);
          } catch (error) {
            if (error instanceof CustodyTokenRejectedError) {
              return c.json({ error: 'custody_mismatch' }, 409);
            }
            return c.json({ error: 'unverified_invocation_context' }, 401);
          }
          if (context.registration?.registrationId !== intent.targetRegistrationId) {
            return c.json({ error: 'registration_mismatch' }, 409);
          }
          const coordinates = {
            commandId: intent.commandRef,
            invocationId: context.invocationId,
            correlationId: context.correlationId,
            idempotencyKey: idempotencyKey(intent.idempotencyKey),
          };
          await input.control.runtime.receipts.transported(coordinates);
          const inserted = await input.control.store.enqueueCommand({
            commandId: intent.commandRef,
            generationId: input.control.runtime.generation.generationId,
            targetRegistrationId: intent.targetRegistrationId,
            idempotencyKey: intent.idempotencyKey,
            action,
            status: 'pending',
          });
          if (!inserted) return c.json({ error: 'duplicate_command' }, 409);
          const refuse = async (reason: string) => {
            await input.control.runtime.receipts.verified(coordinates, 'refused', reason);
            await input.control.store.updateCommand(intent.commandRef, {
              status: 'refused', refusalReason: reason,
            });
            if (reason === 'actuator_unavailable') {
              const actuatorRef = context.registration?.actuatorRef;
              if (actuatorRef) {
                const state = await input.control.targets.inspect(actuatorRef);
                if (state === 'dead' || state === 'parked') {
                  await input.control.store.markRegistrationLost(
                    context.registration!.registrationId,
                    (input.control.now ?? (() => new Date()))().toISOString(),
                  );
                }
              }
            }
            return c.json({ error: reason }, 409);
          };
          let decision;
          if (!input.control.runtime.registration.custodyControlled) {
            try {
              decision = await input.control.runtime.registration.authorize(
                context,
                action,
                parsed.action === 'relaunch'
                  ? { launchContext: parsed.intent.launchContext }
                  : undefined,
              );
            } catch {
              await input.control.store.updateCommand(intent.commandRef, {
                status: 'failed', refusalReason: 'authorization_failed',
              });
              return c.json({ error: 'authorization_failed' }, 502);
            }
            if (!decision.ok) return refuse(decision.reason);
          }
          let resolvedInstruction;
          try {
            resolvedInstruction = await input.control.instructions.resolve({
              commandRef: intent.commandRef,
              registrationId: decision?.ok
                ? decision.registration.registrationId
                : context.registration.registrationId,
              action,
            });
          } catch {
            await input.control.store.updateCommand(intent.commandRef, {
              status: 'failed', refusalReason: 'instruction_resolution_failed',
            });
            return c.json({ error: 'instruction_resolution_failed' }, 502);
          }
          if (!resolvedInstruction) {
            await input.control.runtime.receipts.verified(coordinates, 'refused', 'command_unresolved');
            await input.control.store.updateCommand(intent.commandRef, {
              status: 'refused', refusalReason: 'command_unresolved',
            });
            return c.json({ error: 'command_unresolved' }, 409);
          }
          const reservation = input.control.runtime.admission.reserveBeforeSpawn({
            reservationId: intent.commandRef,
            subjectRef: intent.targetRegistrationId,
          });
          if (!reservation.ok) {
            await input.control.runtime.receipts.verified(coordinates, 'refused', reservation.reason);
            await input.control.store.updateCommand(intent.commandRef, {
              status: 'refused', refusalReason: reservation.reason,
            });
            return c.json({ error: reservation.reason }, 429);
          }
          if (!input.control.runtime.registration.custodyControlled) {
            await input.control.runtime.receipts.verified(coordinates, 'accepted');
            await input.control.store.updateCommand(intent.commandRef, { status: 'accepted' });
          }
          const persistOutcome = async (
            update: { status: 'deferred' | 'failed'; refusalReason?: string },
            outcome: {
              status: 'deferred' | 'failed';
              effectRef?: string;
              actedTargets?: readonly string[];
            },
          ): Promise<Response | null> => {
            try {
              await input.control.store.updateCommand(intent.commandRef, update);
              return null;
            } catch {
              await input.control.store.updateCommand(intent.commandRef, {
                status: 'failed', refusalReason: 'post_effect_persistence_failed',
              }).catch(() => false);
              return c.json({
                error: 'post_effect_persistence_failed', status: outcome.status,
                ...(outcome.effectRef ? { effectRef: outcome.effectRef } : {}),
                ...(outcome.actedTargets ? { actedTargets: outcome.actedTargets } : {}),
              }, 500);
            }
          };
          try {
            if (input.control.runtime.registration.custodyControlled) {
              try {
                decision = await input.control.runtime.registration.authorize(
                  context,
                  action,
                  parsed.action === 'relaunch'
                    ? { launchContext: parsed.intent.launchContext }
                    : undefined,
                );
              } catch {
                await input.control.store.updateCommand(intent.commandRef, {
                  status: 'failed', refusalReason: 'authorization_failed',
                });
                return c.json({ error: 'authorization_failed' }, 502);
              }
              if (!decision.ok) return refuse(decision.reason);
            }
            if (!decision?.ok) throw new Error('authorization decision unavailable');
            let result;
            try {
              const actuationRequest: ActuationRequest = decision.action === 'relaunch' ? {
                registration: decision.registration,
                action: decision.action,
                commandRef: intent.commandRef,
                resolvedInstruction,
                launchContext: decision.launchContext,
              } : {
                registration: decision.registration,
                action: decision.action,
                commandRef: intent.commandRef,
                resolvedInstruction,
              };
              result = await decision.actuator.actuate(actuationRequest);
            } catch {
              const persistenceFailure = await persistOutcome(
                { status: 'failed', refusalReason: 'actuation_failed' },
                { status: 'failed' },
              );
              if (persistenceFailure) return persistenceFailure;
              return c.json({ error: 'actuation_failed' }, 502);
            }
            if (input.control.runtime.registration.custodyControlled) {
              await input.control.runtime.receipts.verified(coordinates, 'accepted');
              await input.control.store.updateCommand(intent.commandRef, { status: 'accepted' });
            }
            if (!result || typeof result !== 'object') {
              const persistenceFailure = await persistOutcome(
                { status: 'failed', refusalReason: 'actuation_failed' },
                { status: 'failed' },
              );
              if (persistenceFailure) return persistenceFailure;
              return c.json({ error: 'actuation_failed', status: 'failed' }, 502);
            }
            if (
              result.outcome !== 'acted'
              && (result.outcome !== 'deferred'
                || input.control.runtime.registration.custodyControlled)
            ) {
              const persistenceFailure = await persistOutcome(
                { status: 'failed', refusalReason: 'actuation_failed' },
                { status: 'failed', effectRef: result.effectRef, actedTargets: result.actedTargets },
              );
              if (persistenceFailure) return persistenceFailure;
              return c.json({
                error: 'actuation_failed', status: 'failed', effectRef: result.effectRef,
                ...(result.actedTargets ? { actedTargets: result.actedTargets } : {}),
              }, 502);
            }
            if (result.outcome === 'deferred') {
              const persistenceFailure = await persistOutcome(
                { status: 'deferred' },
                { status: 'deferred', effectRef: result.effectRef, actedTargets: result.actedTargets },
              );
              if (persistenceFailure) return persistenceFailure;
              return c.json({
                status: 'deferred', effectRef: result.effectRef,
                ...(result.actedTargets ? { actedTargets: result.actedTargets } : {}),
              }, 202);
            }
            const actedAt = (input.control.now ?? (() => new Date()))().toISOString();
            try {
              await input.control.store.updateCommand(intent.commandRef, { status: 'acted', actedAt });
              await input.control.runtime.receipts.acted(coordinates, result.effectRef);
            } catch {
              return c.json({
                error: 'post_effect_persistence_failed', status: 'acted', effectRef: result.effectRef,
              }, 500);
            }
            return c.json({
              status: 'acted', effectRef: result.effectRef,
              ...(result.actedTargets ? { actedTargets: result.actedTargets } : {}),
            });
          } finally {
            input.control.runtime.admission.release(intent.commandRef);
          }
        });
      }
      return router;
    },
  };
}
