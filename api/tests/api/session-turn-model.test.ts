import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import {
  budgetConfig, fixtureQuote, jsonAttempt, MODEL, quotingPlanner, recordingBudget, textResponse,
} from '../../../packages/llm-gateway/tests/fixtures/budget';
import { pool } from '../../src/db/client';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnHost } from '../../src/services/chat/session-turn-host';
import { createSessionTurnModel } from '../../src/services/chat/session-turn-model';

const modelId = `session-turn-${randomUUID()}`;
const scope = { sessionId: randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation-1' };
// The turn deadline is measured on the host's injected clock, so it never depends on how loaded the runner is.
const TURN_DEADLINE_MS = 30_000;
afterAll(async () => {
  await pool.query('DELETE FROM control.model_pricing WHERE id = $1', [modelId]);
  await pool.query(`DELETE FROM chat_stream_events WHERE stream_id IN (SELECT id FROM job_queue WHERE data::jsonb->>'sessionId' = $1)`, [scope.sessionId]);
  await pool.query("DELETE FROM job_queue WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1", [scope.sessionId]);
});

it('reports an allowance refusal at attempt admission as quota exhaustion, not turn-budget exhaustion', async () => {
  // The account/provider allowance refuses the attempt at admission: no hold, no ledger row, no provider
  // call. That is the caller's quota, never the turn's own budget. The API resolves the gateway port from
  // its installed package while the fixture port and the route flow come from the workspace source, so the
  // refusal arrives as an over-budget error the `instanceof` branch does not claim.
  const attempt = vi.fn(textResponse({ inputTokens: 3, outputTokens: 2 }));
  const { planner } = quotingPlanner([jsonAttempt(attempt)]);
  const recorder = recordingBudget();
  const port = recorder.options.port;
  const model = createSessionTurnModel(MODEL, { config: budgetConfig, routePlanner: planner, metering: recorder.metering,
    budget: { ...recorder.options, port: { ...port, admit: async request => {
      await port.admit(request);
      return { kind: 'over-budget', resetAtMs: 0 } as const;
    } }, defaultOutputTokens: 64 } },
  { tenantId: 'tenant-1', principalId: 'user-1', source: 'test', correlationId: 'turn-3' }, { budgetMicros: 10 });
  await expect(model.generate({ instructions: 'answer', task: 'task', view: 'view', tools: [] }, new AbortController().signal, vi.fn()))
    .rejects.toMatchObject({ code: 'session_turn_quota_exhausted' });
  expect(attempt).not.toHaveBeenCalled();
});

it('refuses a chargeable fallback attempt that would exceed the turn allowance', async () => {  // Each attempt is liable for the minimum charge: the first fits the allowance, the fallback does not.
  await pool.query(`INSERT INTO control.model_pricing (id, provider_id, model_id, input_micro_usd_per_mtok,
    output_micro_usd_per_mtok, min_charge_micro_usd, effective_from) VALUES ($1, 'openai', $1, 0, 0, 6, now() - interval '1 day')`,
  [modelId]);
  const fallback = vi.fn(textResponse({ inputTokens: 3, outputTokens: 2 }));
  const { planner } = quotingPlanner(
    [jsonAttempt(async () => { throw Object.assign(new Error('upstream'), { status: 500 }); }), jsonAttempt(fallback)],
    { quote: () => fixtureQuote({ candidates: [{ ...fixtureQuote().candidates[0]!, modelId }] }) });
  const recorder = recordingBudget();
  const model = createSessionTurnModel(MODEL, {
    config: budgetConfig, routePlanner: planner, metering: recorder.metering, budget: { ...recorder.options, defaultOutputTokens: 64 },
  }, { tenantId: 'tenant-1', principalId: 'user-1', source: 'test', correlationId: 'turn-1' }, { budgetMicros: 10 });
  await expect(model.generate({ instructions: 'answer', task: 'task', view: 'view', tools: [] }, new AbortController().signal, vi.fn()))
    .rejects.toMatchObject({ code: 'session_turn_budget_exhausted' });
  expect(fallback).not.toHaveBeenCalled();
  expect(recorder.events).toEqual(['admit', 'mark:hold-1:0', 'settle']);
});

it('distinguishes quota exhaustion from turn-budget exhaustion in the terminal event', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../packages/cluster-mesh/tests/conformance/session-turn.json', import.meta.url), 'utf8'));
    const authority = { tenantId: 'tenant-1', context: { ...scope, principal: { principalId: 'actor-1' }, workspace: scope },
    binding: { ...scope, tenantId: 'tenant-1', principalId: 'actor-1', status: 'attached' }, generation: { ...scope, status: 'active' },
    lease: { sessionRef: scope, generationId: scope.generationId, expiresAt: Date.now() + 60_000 } } as const;
  const quota = createSessionTurnModel(MODEL, { config: budgetConfig, routePlanner: quotingPlanner([]).planner, metering: recordingBudget().metering,
    budget: { ...recordingBudget(() => ({ kind: 'over-budget', resetAtMs: 0 })).options, defaultOutputTokens: 64 } },
  { tenantId: 'tenant-1', principalId: 'user-1', source: 'test', correlationId: 'turn-2' }, { budgetMicros: 10 });
  const spend = vi.fn(async (_request: unknown, _signal: AbortSignal, record: (usage: object) => void) => {
    record({ contextTokens: 1, inputTokens: 1, outputTokens: 1, estimatedSpendMicros: 10 });
    return { call: { id: 'call-1', command: 'pwd', timeoutMs: 100 } };
  });
  const host = createSessionTurnHost(pool, async () => authority, turn => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: turn.task === 'quota' ? quota : { generate: spend as never }, memory: { read: async () => 'view' },
      shell: { execute: async () => ({ stdout: '/repo', stderr: '', exitCode: 0, truncated: false }) } },
  }));
  const terminal = async (task: string) => {
    const turn = { ...scope, turnId: randomUUID(), task, payloadDigest: createHash('sha256').update(task).digest('hex') };
    await host.submit(turn, authority);
    for await (const event of host.stream({ ...turn, afterSequence: 0 }, authority, new AbortController().signal)) {
      if (event.type === 'terminal') return event;
    }
  };
  expect(await terminal('quota')).toMatchObject({ reason: 'exhausted', code: fixture.refusals.quota.event.code });
  expect(await terminal('budget')).toMatchObject({ reason: 'exhausted', code: fixture.refusals.budget.event.code });
});
