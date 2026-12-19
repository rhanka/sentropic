import { z } from 'zod';
import { CURSOR_MAX_BYTES, CURSOR_MAX_LIMIT } from './cursor';
import { LIVE_FRESHNESS_POLICY_VERSION } from './freshness';

const text = z.string().min(1).regex(/\S/u).refine(value => !value.includes('\0'));
const workspaceId = text.max(128);
const declarationId = z.string().regex(/^decl:[a-zA-Z0-9._:-]+$/u);
const cloneId = z.string().regex(/^clone:[a-zA-Z0-9._:-]+$/u);
const worktreeId = z.string().regex(/^wt:[a-zA-Z0-9._:-]+$/u);
const identity = { declarationId, cloneId, worktreeId };
const revision = z.number().int().positive();
const authorizedRoots = z.array(text).min(1);
const policyVersion = z.literal(LIVE_FRESHNESS_POLICY_VERSION);
const pairedBinding = { dependentRequired: { serverWorkspaceId: ['bindingRevision'],
  bindingRevision: ['serverWorkspaceId'] } };

const declare = z.strictObject({
  ...identity, authorizedRoots, policyVersion,
  liveCapability: z.literal('live'),
  declarationRevision: z.literal(1),
  hostFingerprint: text.max(256).optional(),
  identityUncertainty: z.array(z.enum(['missing_history', 'shallow_history']))
    .refine(values => new Set(values).size === values.length).meta({ uniqueItems: true }),
  serverWorkspaceId: workspaceId.optional(),
  bindingRevision: z.literal(1).optional(),
}).refine(args => (args.serverWorkspaceId === undefined) === (args.bindingRevision === undefined))
  .refine(args => args.hostFingerprint !== undefined || args.identityUncertainty.includes('missing_history'))
  .meta({ ...pairedBinding, anyOf: [{ required: ['hostFingerprint'] },
    { properties: { identityUncertainty: { contains: { const: 'missing_history' } } } }] });

const revise = z.strictObject({
  ...identity, expectedDeclarationRevision: revision,
  patch: z.strictObject({
    authorizedRoots: authorizedRoots.optional(),
    policyVersion: policyVersion.optional(),
    serverWorkspaceId: workspaceId.optional(),
    bindingRevision: revision.optional(),
  }).refine(value => Object.keys(value).length > 0).meta({ minProperties: 1, ...pairedBinding }),
});

const withdraw = z.strictObject({
  ...identity, declarationRevision: revision,
  reason: z.enum(['workspace-remove', 'owner-request', 'policy-withdrawn']),
  requestPrivatePurge: z.strictObject({
    purgePrivateSnapshots: z.literal(true), purgeDerivedIndexes: z.literal(true),
    revokeDecryptability: z.literal(true), preserveCommittedHistory: z.literal(true),
  }),
});

const list = z.strictObject({
  workspaceId: workspaceId.optional(), cloneId: cloneId.optional(),
  includeWithdrawn: z.boolean().optional(),
  limit: revision.max(CURSOR_MAX_LIMIT).optional(),
  cursor: z.string().min(1).max(CURSOR_MAX_BYTES).optional(),
});
const status = z.strictObject({ workspaceId, declarationId: declarationId.optional(),
  cloneId: cloneId.optional(), worktreeId: worktreeId.optional() });

export const gitInputs = { declare, revise, withdraw, list, status };
export type GitOperation = keyof typeof gitInputs;
export type GitInput<K extends GitOperation> = z.infer<typeof gitInputs[K]>;
