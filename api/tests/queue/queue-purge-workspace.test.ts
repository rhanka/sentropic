import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { jobQueue } from '../../src/db/schema';
import { putCmWorkspaceMember } from '../../src/services/identity/cm-tenancy';
import { queueManager } from '../../src/services/queue-manager';
import { createTestId } from '../utils/test-helpers';
import { authenticatedRequest, cleanupAuthData, createAuthenticatedUser, type TestUser } from '../utils/auth-helper';

const HOUR = 60 * 60 * 1000;

describe('Queue purge of the selected workspace', () => {
  const controllers = (queueManager as unknown as { jobControllers: Map<string, AbortController> }).jobControllers;
  let admin: TestUser;
  let owner: TestUser;
  let other: TestUser;

  /** One waiting, one recent, one long-running and one finished job, the running ones with a controller. */
  const seed = async (workspaceId: string) => {
    const id = createTestId();
    const row = (name: string, status: string, startedAt: Date | null) =>
      ({ id: `${id}-${name}`, type: 'organization_enrich', data: '{}', status, startedAt, workspaceId });
    await db.insert(jobQueue).values([
      row('waiting', 'pending', null),
      row('recent', 'processing', new Date()),
      row('long', 'processing', new Date(Date.now() - 3 * HOUR)),
      row('done', 'completed', new Date()),
    ]);
    for (const name of ['recent', 'long']) controllers.set(`${id}-${name}`, new AbortController());
    return { stopped: (name: string) => controllers.get(`${id}-${name}`)!.signal.aborted };
  };
  const names = async (user: TestUser) => (await db.select({ id: jobQueue.id }).from(jobQueue)
    .where(eq(jobQueue.workspaceId, user.workspaceId!))).map(({ id }) => id.split('-').at(-1)).sort();
  const purge = async (user: TestUser, workspace: TestUser, path: string, status: string) => {
    const response = await authenticatedRequest(app, 'POST',
      `/api/v1/queue/${path}?workspace_id=${workspace.workspaceId}`, user.sessionToken!, { status });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    admin = await createAuthenticatedUser('admin_app');
    owner = await createAuthenticatedUser('editor');
    other = await createAuthenticatedUser('editor');
    await putCmWorkspaceMember(owner.workspaceId!, admin.id, 'viewer');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    controllers.clear();
    await db.delete(jobQueue).where(inArray(jobQueue.workspaceId, [owner.workspaceId!, other.workspaceId!]));
    await cleanupAuthData();
  });

  it.each([
    ['purge', 'pending', 1, ['done', 'long', 'recent'], []],
    ['purge', 'processing', 1, ['done', 'recent', 'waiting'], ['long']],
    ['purge', 'all', 4, [], ['long', 'recent']],
    ['purge-mine', 'all', 4, [], ['long', 'recent']],
  ])('%s %s acts on one workspace and answers the real count', async (path, status, count, left, stopped) => {
    const pause = vi.spyOn(queueManager, 'pause');
    const selected = await seed(owner.workspaceId!);
    const theirs = await seed(other.workspaceId!);

    expect(await purge(admin, owner, path, status)).toEqual({ status: 200, body: { success: true, purgedCount: count } });

    expect(await names(owner)).toEqual(left);
    expect(['long', 'recent'].filter(selected.stopped)).toEqual(stopped);
    expect(await names(other)).toEqual(['done', 'long', 'recent', 'waiting']);
    expect(['long', 'recent'].filter(theirs.stopped)).toEqual([]);
    expect(pause).not.toHaveBeenCalled();
  });

  it('refuses the purge to other roles and deletes nothing', async () => {
    await seed(other.workspaceId!);
    expect((await purge(other, other, 'purge', 'all')).status).toBe(403);
    expect(await names(other)).toHaveLength(4);
  });
});
