import { Hono, type Context } from 'hono';
import { queueManager } from '../../services/queue-manager';
import { db } from '../../db/client';
import { sql } from 'drizzle-orm';
import { requireRole } from '../../middleware/rbac';
import { getWorkspaceRole } from '../../services/workspace-access';
import { ADMIN_WORKSPACE_ID } from '../../db/schema';
import { readStreamEvents } from '../../services/stream-service';

const queueRouter = new Hono();

async function resolveTargetWorkspaceId(c: Context): Promise<string> {
  const { role, workspaceId, userId } = c.get('user') as { role: string; workspaceId: string; userId: string };
  const requested = c.req.query('workspace_id');

  // Default: always own workspace
  if (!requested) return workspaceId;

  // Only admin_app can request another workspace
  if (role !== 'admin_app') return workspaceId;

  // Admin workspace always allowed
  if (requested === ADMIN_WORKSPACE_ID) return requested;

  const accessRole = await getWorkspaceRole(userId, requested);
  if (!accessRole) {
    throw new Error('Workspace not accessible');
  }
  return requested;
}

// GET /queue/jobs - Récupérer tous les jobs
queueRouter.get('/jobs', async (c) => {
  try {
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const jobs = await queueManager.getAllJobs({ workspaceId: targetWorkspaceId });
    return c.json(jobs);
  } catch (error) {
    console.error('Error fetching jobs:', error);
    return c.json({ message: 'Failed to fetch jobs' }, 500);
  }
});

// GET /queue/jobs/:id - Récupérer le statut d'un job
queueRouter.get('/jobs/:id', async (c) => {
  try {
    const jobId = c.req.param('id');
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const job = await queueManager.getJobStatus(jobId);
    
    if (!job) {
      return c.json({ message: 'Job not found' }, 404);
    }

    if (job.workspaceId && job.workspaceId !== targetWorkspaceId) {
      return c.json({ message: 'Job not found' }, 404);
    }
    
    return c.json(job);
  } catch (error) {
    console.error('Error fetching job status:', error);
    return c.json({ message: 'Failed to fetch job status' }, 500);
  }
});

queueRouter.get('/jobs/:id/stream-bootstrap', async (c) => {
  try {
    const jobId = c.req.param('id');
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const job = await queueManager.getJobStatus(jobId);

    if (!job) {
      return c.json({ message: 'Job not found' }, 404);
    }

    if (job.workspaceId && job.workspaceId !== targetWorkspaceId) {
      return c.json({ message: 'Job not found' }, 404);
    }

    const limitRaw = Number(c.req.query('limit') || '500');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(5000, Math.floor(limitRaw))) : 500;
    const events = await readStreamEvents(job.streamId, undefined, limit);

    return c.json({
      jobId: job.id,
      streamId: job.streamId,
      events: events.map((event) => ({
        eventType: event.eventType,
        data: event.data,
        sequence: event.sequence,
        createdAt: event.createdAt,
      })),
    });
  } catch (error) {
    console.error('Error fetching job stream bootstrap:', error);
    return c.json({ message: 'Failed to fetch job stream bootstrap' }, 500);
  }
});

// POST /queue/jobs/:id/cancel - Annuler un job
queueRouter.post('/jobs/:id/cancel', async (c) => {
  try {
    const jobId = c.req.param('id');
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const originalJob = await queueManager.getJobStatus(jobId);
    if (!originalJob) {
      return c.json({ message: 'Job not found' }, 404);
    }
    if (originalJob.workspaceId && originalJob.workspaceId !== targetWorkspaceId) {
      return c.json({ message: 'Job not found' }, 404);
    }

    const result = await queueManager.cancelJob(jobId, 'user_cancel');
    if (!result) {
      return c.json({ message: 'Job not found' }, 404);
    }

    return c.json({
      success: true,
      message: 'Job cancelled successfully',
      status: result.status,
    });
  } catch (error) {
    console.error('Error cancelling job:', error);
    return c.json({ message: 'Failed to cancel job' }, 500);
  }
});

// POST /queue/jobs/:id/retry - Relancer un job
queueRouter.post('/jobs/:id/retry', async (c) => {
  try {
    const jobId = c.req.param('id');
    
    // Récupérer le job original
    const originalJob = await queueManager.getJobStatus(jobId);
    if (!originalJob) {
      return c.json({ message: 'Job not found' }, 404);
    }
    
    if (originalJob.status !== 'failed') {
      return c.json({ message: 'Can only retry failed jobs' }, 400);
    }
    
    // Créer un nouveau job avec les mêmes données
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    if (originalJob.workspaceId && originalJob.workspaceId !== targetWorkspaceId) {
      return c.json({ message: 'Job not found' }, 404);
    }
    const newJobId = await queueManager.addJob(originalJob.type, originalJob.data, { workspaceId: targetWorkspaceId });
    
    return c.json({ 
      success: true, 
      message: 'Job retried successfully',
      newJobId 
    });
  } catch (error) {
    console.error('Error retrying job:', error);
    return c.json({ message: 'Failed to retry job' }, 500);
  }
});

// DELETE /queue/jobs/:id - Supprimer un job
queueRouter.delete('/jobs/:id', async (c) => {
  try {
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const id = c.req.param('id');
    const job = await queueManager.getJobStatus(id);
    if (!job) {
      return c.json({ message: 'Job not found' }, 404);
    }
    if (job.workspaceId && job.workspaceId !== targetWorkspaceId) {
      return c.json({ message: 'Job not found' }, 404);
    }
    // Supprimer le job de la base de données
    await db.run(sql`
      DELETE FROM job_queue WHERE id = ${id} AND workspace_id = ${targetWorkspaceId}
    `);
    return c.json({ success: true, message: 'Job deleted successfully' });
  } catch (error) {
    console.error('Error deleting job:', error);
    return c.json({ message: 'Failed to delete job' }, 500);
  }
});

// GET /queue/stats - Statistiques de la queue
queueRouter.get('/stats', async (c) => {
  try {
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const jobs = await queueManager.getAllJobs({ workspaceId: targetWorkspaceId });
    
    const stats = {
      total: jobs.length,
      pending: jobs.filter(j => j.status === 'pending').length,
      processing: jobs.filter(j => j.status === 'processing').length,
      completed: jobs.filter(j => j.status === 'completed').length,
      failed: jobs.filter(j => j.status === 'failed').length,
      byType: {
        organization_enrich: jobs.filter(j => j.type === 'organization_enrich').length,
        organization_targets_join: jobs.filter(j => j.type === 'organization_targets_join').length,
        matrix_generate: jobs.filter(j => j.type === 'matrix_generate').length,
        initiative_list: jobs.filter(j => j.type === 'initiative_list').length,
        initiative_detail: jobs.filter(j => j.type === 'initiative_detail').length,
        document_summary: jobs.filter(j => j.type === 'document_summary').length,
        docx_generate: jobs.filter(j => j.type === 'docx_generate').length,
      }
    };
    
    return c.json(stats);
  } catch (error) {
    console.error('Error fetching queue stats:', error);
    return c.json({ message: 'Failed to fetch queue stats' }, 500);
  }
});

/** Rows removed by a DELETE: node-postgres reports them as `rowCount`. */
const deletedRows = (result: unknown): number =>
  (result as { rowCount?: number | null }).rowCount ?? 0;

/** Stop the running jobs of one workspace and delete all its jobs. */
async function purgeAllWorkspaceJobs(workspaceId: string, reason: string): Promise<number> {
  // Waiting jobs go first: none of them starts while the running ones are stopped, so the queue
  // keeps serving the other workspaces without a pause.
  const waiting = await db.run(sql`
    DELETE FROM job_queue WHERE workspace_id = ${workspaceId} AND status = 'pending'
  `);
  await queueManager.cancelProcessingForWorkspace(workspaceId, reason);
  const others = await db.run(sql`DELETE FROM job_queue WHERE workspace_id = ${workspaceId}`);
  return deletedRows(waiting) + deletedRows(others);
}

// POST /queue/purge - Delete jobs of the selected workspace
queueRouter.post('/purge', requireRole('admin_app'), async (c) => {
  try {
    const targetWorkspaceId = await resolveTargetWorkspaceId(c);
    const { status = 'pending' } = await c.req.json().catch(() => ({}));
    let purgedCount = 0;

    if (status === 'force' || status === 'all') {
      purgedCount = await purgeAllWorkspaceJobs(targetWorkspaceId, 'purge');
    } else if (status === 'processing') {
      // Only the jobs that have been running for more than two hours
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const jobs = await queueManager.getAllJobs({ workspaceId: targetWorkspaceId });
      for (const job of jobs) {
        if (job.status !== 'processing' || !job.startedAt || job.startedAt >= twoHoursAgo) continue;
        await queueManager.cancelJob(job.id, 'purge');
        purgedCount += deletedRows(await db.run(sql`
          DELETE FROM job_queue WHERE id = ${job.id} AND workspace_id = ${targetWorkspaceId}
        `));
      }
    } else {
      purgedCount = deletedRows(await db.run(sql`
        DELETE FROM job_queue WHERE workspace_id = ${targetWorkspaceId} AND status = ${status}
      `));
    }

    return c.json({ success: true, purgedCount });
  } catch (error) {
    console.error('Error purging queue:', error);
    return c.json({ message: 'Failed to purge queue' }, 500);
  }
});

// POST /queue/purge-global - Purger les jobs (tous workspaces)
queueRouter.post('/purge-global', requireRole('admin_app'), async (c) => {
  let paused = false;
  try {
    const { status } = await c.req.json().catch(() => ({ status: 'all' as string }));

    queueManager.pause();
    paused = true;
    await queueManager.cancelAllProcessing('purge-global');

    if (status === 'force' || status === 'all') {
      await db.run(sql`
        UPDATE job_queue
        SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error = 'Job cancelled by purge-global'
        WHERE status IN ('pending','processing')
      `);
      const del = await db.run(sql`DELETE FROM job_queue`);
      const purgedCount = deletedRows(del);
      console.log(`🧹 Purged GLOBAL ALL jobs: ${purgedCount}`);
      return c.json({
        success: true,
        purgedCount
      });
    }

    if (status === 'processing') {
      // Purger les jobs en cours depuis plus de 2h (probablement bloqués)
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const del = await db.run(sql`
        DELETE FROM job_queue
        WHERE status = 'processing' AND started_at IS NOT NULL AND started_at < ${twoHoursAgo}
      `);
      const purgedCount = deletedRows(del);
      console.log(`🧹 Purged GLOBAL stuck processing jobs: ${purgedCount}`);
      return c.json({
        success: true,
        purgedCount
      });
    }

    // Purge by exact status, globally
    const del = await db.run(sql`
      DELETE FROM job_queue
      WHERE status = ${status}
    `);
    const purgedCount = deletedRows(del);
    console.log(`🧹 Purged GLOBAL jobs (status=${status}): ${purgedCount}`);
    return c.json({
      success: true,
      purgedCount
    });
  } catch (error) {
    console.error('Error purging queue globally:', error);
    return c.json({ message: 'Failed to purge queue globally' }, 500);
  } finally {
    if (paused) queueManager.resume();
  }
});

// POST /queue/purge-mine - Purger les jobs du workspace courant (utilisateur)
queueRouter.post('/purge-mine', async (c) => {
  try {
    const { workspaceId } = c.get('user') as { workspaceId: string };
    const { status } = await c.req.json().catch(() => ({ status: 'all' as string }));

    if (status === 'force' || status === 'all') {
      return c.json({ success: true, purgedCount: await purgeAllWorkspaceJobs(workspaceId, 'purge-mine') });
    }

    // Best-effort: cancel in-flight jobs for this workspace only.
    await queueManager.cancelProcessingForWorkspace(workspaceId, 'purge-mine');

    // Purge by status for current workspace
    const del = await db.run(sql`
      DELETE FROM job_queue
      WHERE workspace_id = ${workspaceId} AND status = ${status}
    `);
    const purgedCount = deletedRows(del);
    return c.json({ success: true, purgedCount });
  } catch (error) {
    console.error('Error purging my queue:', error);
    return c.json({ message: 'Failed to purge my queue' }, 500);
  }
});

// POST /queue/pause - Mettre en pause le traitement
queueRouter.post('/pause', requireRole('admin_app'), async (c) => {
  try {
    queueManager.pause();
    return c.json({ success: true });
  } catch (error) {
    console.error('Error pausing queue:', error);
    return c.json({ message: 'Failed to pause queue' }, 500);
  }
});

// POST /queue/resume - Reprendre le traitement
queueRouter.post('/resume', requireRole('admin_app'), async (c) => {
  try {
    queueManager.resume();
    return c.json({ success: true });
  } catch (error) {
    console.error('Error resuming queue:', error);
    return c.json({ message: 'Failed to resume queue' }, 500);
  }
});

// POST /queue/cancel-all - Annuler tous les jobs en cours
queueRouter.post('/cancel-all', requireRole('admin_app'), async (c) => {
  try {
    await queueManager.cancelAllProcessing('manual-cancel');
    return c.json({ success: true });
  } catch (error) {
    console.error('Error cancelling jobs:', error);
    return c.json({ message: 'Failed to cancel jobs' }, 500);
  }
});

export default queueRouter;
