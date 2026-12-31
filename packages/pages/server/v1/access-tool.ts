import { createHash } from 'node:crypto';
import type { ShareRole } from '../../core/src/ports/pages.ts';

const uuid = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

/** Replaces the definition of the package. No `oneOf` at the top: some clients then hide the fields. */
export const setAccessTool = {
  description: 'Give a person access to a page you own, change their role, or take the access away. ' +
    'grant=read: reads. grant=comment: reads and comments. ' +
    'Call again with the other value to move the person, in both directions. ' +
    'principalId is the userRef from artifacts_lookup_people or artifacts_list_access. ' +
    'Use a new idempotencyKey for each change. artifacts_list_access shows each role.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['artifactId', 'action', 'principalId', 'idempotencyKey'],
    properties: {
      artifactId: { type: 'string', pattern: uuid },
      action: { type: 'string', enum: ['grant', 'revoke'] },
      principalId: { type: 'string', minLength: 1, maxLength: 256 },
      grant: { type: 'string', enum: ['read', 'comment'],
        description: 'Required with action=grant. Never with action=revoke.' },
      idempotencyKey: { type: 'string', minLength: 1, description:
        'Nonblank by JavaScript trim(); the active profile bounds its length in UTF-16 units; original bytes retained.' },
    },
  },
};

/** The package knows only the grant `read`: the role travels beside the call. */
export function splitAccess(args: unknown): { args: unknown; role?: ShareRole } {
  const call = args as Record<string, unknown> | null | undefined;
  if (call?.action !== 'grant') return { args };
  if (call.grant === 'read') return { args, role: 'viewer' };
  if (call.grant !== 'comment') return { args }; // The package refuses it.
  // Another key: once rewritten, `read` and `comment` are the same command, and the same key would replay the first.
  const key = call.idempotencyKey;
  const valid = typeof key === 'string' && key.trim() !== '' && key.length <= 256;
  return { role: 'commenter', args: { ...call, grant: 'read', ...(valid && { idempotencyKey:
    createHash('sha256').update(JSON.stringify(['pages-set-access/comment/v1', key])).digest('hex') }) } };
}
