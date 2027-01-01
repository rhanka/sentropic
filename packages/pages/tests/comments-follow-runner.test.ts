import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SiteActor } from '../server/ports.ts';
import { commentsFollowTool, runCommentsFollow, type CommentsToolDeps } from '../server/v1/comments-tool.ts';

const artifactId = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
// The public key of the contract test vector: canonical base64url, 32 bytes.
const key = 'ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ';
const actor = {} as SiteActor;

function depsWith(follow: CommentsToolDeps['follow']): CommentsToolDeps {
  return {
    get: async () => { throw new Error('unused'); },
    comments: { enabled: true } as CommentsToolDeps['comments'],
    follow,
  };
}

test('an accept that fails answers comments_unavailable through the tool', async () => {
  const out = await runCommentsFollow({ artifactId, key }, actor, depsWith({
    accept: async () => { throw new Error('store down'); },
  }));
  assert.equal(out.ok, false);
  assert.deepEqual(out.body, { code: 'comments_unavailable', retryable: true,
    message: 'Comments are temporarily unavailable. Retry the same call later.' });
});

test('follow_limit and the accepted key pass through the tool unchanged', async () => {
  const limited = await runCommentsFollow({ artifactId, key }, actor, depsWith({
    accept: async () => ({ ok: false, code: 'follow_limit' }),
  }));
  assert.deepEqual(limited, { ok: false, body: { code: 'follow_limit' } });
  const until = '2027-01-04T12:00:00.000Z';
  const accepted = await runCommentsFollow({ artifactId, key }, actor, depsWith({
    accept: async () => ({ ok: true, until, stopped: true }),
  }));
  assert.deepEqual(accepted, { ok: true, body: { artifactId, until, stopped: true } });
  const unplugged = await runCommentsFollow({ artifactId, key }, actor, depsWith(null));
  assert.equal(unplugged.ok, false);
  assert.deepEqual(unplugged.body, { code: 'comments_unavailable', retryable: false,
    message: 'Comments are switched off on this site.' });
});

test('the follow description gives the follow_limit sentence and the once command', () => {
  assert.ok(commentsFollowTool.description.includes(
    'follow_limit: Ten pages are already listened to. Tell the user: this page works on request.'));
  assert.ok(commentsFollowTool.description.includes(
    'cluster-mesh pages follow --site <origin> --page <artifactId> --as <instance> --once'));
});
