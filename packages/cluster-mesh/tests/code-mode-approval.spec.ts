import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { approvalMatches, createApprovedWriteSet, evaluateReadOnlyPilot, type WriteApprovalPort } from '../src/code-mode/approval.js';

const authority = { actorId: 'actor', tenantId: 'tenant', workspaceId: 'workspace', clientId: 'client' };
const read = { command: 'read_fixture', target: 'fixture', effect: 'read' } as const;

it('binds an immutable plan to the exact bytes, targets and six approval fields', async () => {
  const source = new TextEncoder().encode('write_fixture fixture');
  const writes = [{ command: 'write_fixture', target: 'fixture' }];
  const plan = createApprovedWriteSet(authority, source, writes);
  const { actorId, tenantId, workspaceId, clientId, codeSha256, writePlanHash } = plan;
  const binding = { actorId, tenantId, workspaceId, clientId, codeSha256, writePlanHash };
  expect(createApprovedWriteSet(authority, new TextEncoder().encode('write_fixture fixture\n'), writes).codeSha256).not.toBe(codeSha256);
  expect(createApprovedWriteSet(authority, source, [{ ...writes[0]!, target: 'other' }]).writePlanHash).not.toBe(writePlanHash);
  writes[0]!.target = 'mutated';
  expect(plan.writes[0]?.target).toBe('fixture');
  expect(Object.isFrozen(plan.writes[0]) && Object.isFrozen(plan.writes) && Object.isFrozen(plan)).toBe(true);

  let used = false;
  const decisions: WriteApprovalPort = {
    request: async () => ({ status: 'write_approval_required', approvalRef: 'human-fixture' }),
    async consume(approvalRef, actual) {
      if (approvalRef !== 'human-fixture' || !approvalMatches(plan, actual)) return { allowed: false, code: 'approval_invalid' };
      if (used) return { allowed: false, code: 'approval_replayed' };
      used = true;
      return { allowed: true };
    },
  };
  const decision = await decisions.request(plan);
  if (!('approvalRef' in decision)) throw new Error('Fixture challenge must be created');
  for (const key of Object.keys(binding) as (keyof typeof binding)[]) {
    expect(await decisions.consume(decision.approvalRef, { ...binding, [key]: 'mismatch' }))
      .toEqual({ allowed: false, code: 'approval_invalid' });
  }
  expect(await decisions.consume(decision.approvalRef, binding)).toEqual({ allowed: true });
  expect(await decisions.consume(decision.approvalRef, binding)).toEqual({ allowed: false, code: 'approval_replayed' });
});

it('preflights every operation before dispatch in the read-only pilot', () => {
  const dispatch = vi.fn();
  for (const [candidate, code] of [
    [{ ...read, effect: 'rights-or-sharing' }, 'direct_call_required'],
    [{ ...read, effect: 'destructive' }, 'direct_call_required'],
    [{ ...read, effect: 'external-send' }, 'direct_call_required'],
    [{ ...read, effect: 'content-write', exposesOutsideWorkspace: true }, 'direct_content_confirmation_required'],
    [{ ...read, effect: 'content-write', exposesOutsideWorkspace: false }, 'write_policy_read_only'],
    [{ ...read, command: undefined }, 'dynamic_tool_dispatch_forbidden'],
    [{ ...read, target: undefined }, 'target_unresolved'],
    [{ ...read, effect: undefined }, 'unqualified_write_tool'],
  ] as const) {
    const outcome = evaluateReadOnlyPilot([read, candidate]);
    if (outcome.allowed) dispatch();
    expect(outcome).toEqual({ allowed: false, code });
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(evaluateReadOnlyPilot([read])).toEqual({ allowed: true });
});

it('declares the approval module in the package exports', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(manifest.exports['./code-mode/approval']).toEqual({
    types: './dist/code-mode/approval.d.ts', import: './dist/code-mode/approval.js',
  });
});
