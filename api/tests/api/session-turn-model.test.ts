import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import {
  budgetConfig, fixtureQuote, jsonAttempt, MODEL, quotingPlanner, recordingBudget, textResponse,
} from '../../../packages/llm-gateway/tests/fixtures/budget';
import { pool } from '../../src/db/client';
import { createSessionTurnModel } from '../../src/services/chat/session-turn-model';

const modelId = `session-turn-${randomUUID()}`;
afterAll(async () => { await pool.query('DELETE FROM control.model_pricing WHERE id = $1', [modelId]); });

it('refuses a chargeable fallback attempt that would exceed the turn allowance', async () => {
  // Each attempt is liable for the minimum charge: the first fits the allowance, the fallback does not.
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
