import { and, asc, eq, exists, lte, sql } from 'drizzle-orm';
import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import type { db } from '../../db/client';
import { sessionWorkspaceBindings } from '../../db/control-schema';
import { jobQueue } from '../../db/schema';
import { createDrizzleBindingStore, type DrizzleBindingStoreHooks } from '../cluster-mesh/session-workspace';
import { compensateSessionTurnAdoption, hasSameBindingIdentity } from './session-turn-adoption';

export const SESSION_TURN_ADOPTION_JOB = 'session_turn_adoption';
const pending = and(eq(jobQueue.type, SESSION_TURN_ADOPTION_JOB), eq(jobQueue.status, 'turn_adoption_pending'));
const marker = (binding: SessionWorkspaceBinding) => and(pending,
  eq(jobQueue.id, `${SESSION_TURN_ADOPTION_JOB}:${binding.bindingId}:${binding.version}`));

export const createSessionTurnAdoptionStore = (database: typeof db, hooks?: DrizzleBindingStoreHooks) => {
  const isPending = async (binding: SessionWorkspaceBinding): Promise<boolean> => {
    const [job] = await database.select({ id: jobQueue.id }).from(jobQueue).where(marker(binding));
    return !!job;
  };

  const record = async (tx: Pick<typeof db, 'insert'>, binding: SessionWorkspaceBinding): Promise<void> => {
    // Written in the binding transaction. The grace period lets the live request settle first.
    await tx.insert(jobQueue).values({ id: `${SESSION_TURN_ADOPTION_JOB}:${binding.bindingId}:${binding.version}`,
      type: SESSION_TURN_ADOPTION_JOB, status: 'turn_adoption_pending', workspaceId: binding.workspaceId,
      data: JSON.stringify(binding), startedAt: sql`now() + interval '1 minute'` });
  };

  const complete = async (binding: SessionWorkspaceBinding, transitioned: boolean): Promise<boolean> => {
    if (!transitioned) return !await isPending(binding);
    const stillAttached = database.select({ id: sessionWorkspaceBindings.bindingId }).from(sessionWorkspaceBindings)
      .where(and(eq(sessionWorkspaceBindings.bindingId, binding.bindingId),
        eq(sessionWorkspaceBindings.version, binding.version), eq(sessionWorkspaceBindings.status, 'attached')));
    const [job] = await database.delete(jobQueue).where(and(marker(binding), exists(stillAttached)))
      .returning({ id: jobQueue.id });
    return !!job;
  };

  const release = (binding: SessionWorkspaceBinding, detached: SessionWorkspaceBinding): Promise<boolean> =>
    database.transaction(async tx => {
      // Completion and every retry contend on this same marker. A failed write rolls back its cleanup.
      const [job] = await tx.select({ id: jobQueue.id }).from(jobQueue).where(marker(binding)).for('update');
      if (!job) return true;
      const bindings = createDrizzleBindingStore(tx, hooks);
      if (!await bindings.compareAndSet(binding, detached)) {
        const current = await bindings.findBySession(binding.sessionId);
        if (current?.status === 'attached' && hasSameBindingIdentity(current, binding)) return false;
      }
      // The exact adoption is detached, deleted or superseded according to the primary store.
      await tx.delete(jobQueue).where(marker(binding));
      return true;
    });

  const reconcile = async (sessionId?: string, now?: Date): Promise<void> => {
    const due = await database.select({ data: jobQueue.data }).from(jobQueue).where(and(pending,
      now ? lte(jobQueue.startedAt, now) : sql`${jobQueue.startedAt} <= now()`,
      sessionId === undefined ? undefined : sql`${jobQueue.data}::jsonb->>'sessionId' = ${sessionId}`))
      .orderBy(asc(jobQueue.startedAt), asc(jobQueue.id)).limit(32);
    for (const job of due) {
      const binding: SessionWorkspaceBinding = JSON.parse(job.data);
      await compensateSessionTurnAdoption(binding, release);
    }
  };

  return { complete, isPending, reconcile, record, release };
};
