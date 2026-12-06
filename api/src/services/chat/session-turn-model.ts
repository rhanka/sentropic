import type { SessionTurnPorts } from '@sentropic/chat-core';
import { runRouteJsonFlow, type CostContext, type GatewayBudgetOptions, type RouteFlowDeps } from '@sentropic/llm-gateway';
import { sql } from 'drizzle-orm';
import type { SessionTurnRefusalCode } from '@sentropic/cluster-mesh/sessions/turn';
import type { RouteQuote } from '@sentropic/llm-mesh';
import type OpenAI from 'openai';
import { z } from 'zod';
import { db } from '../../db/client';
import { attemptLiability, DEFAULT_UNENFORCED_OUTPUT_TOKENS, loadPricing, type LedgerTx } from '../llm-metering/budget-admission';

const argumentsSchema = z.strictObject({ command: z.string(), timeout_ms: z.number().int().positive() });
export class SessionTurnRefusal extends Error {
  constructor(readonly code: SessionTurnRefusalCode) { super(code); }
}

// Worst-case liability of one attempt over the quoted candidates; undefined (refuse) when a price is missing.
const attemptCeiling = async (quote: RouteQuote | undefined) => {
  let ceiling = 0n;
  for (const candidate of quote?.candidates ?? []) {
    const price = await loadPricing(db as unknown as LedgerTx, candidate.providerId, candidate.modelId, new Date());
    if (!price) return undefined;
    const liability = attemptLiability(price, candidate.allowance,
      candidate.outputCeilingEnforced ? candidate.allowance.outputTokens : DEFAULT_UNENFORCED_OUTPUT_TOKENS);
    if (liability > ceiling) ceiling = liability;
  }
  return quote?.candidates.length ? ceiling : undefined;
};

export function createSessionTurnModel(
  model: string, gateway: RouteFlowDeps & { budget: GatewayBudgetOptions & { defaultOutputTokens: number } }, cost: CostContext,
  allowance: { budgetMicros: number },
): SessionTurnPorts['model'] {
  let spent = 0n;
  return { async generate(request, signal, record) {
    // Every provider attempt, fallbacks included, is admitted against the remaining turn allowance first.
    const port = gateway.budget.port, quotes = new Map<string, RouteQuote>();
    let committed = 0n, refused = false, allowanceRefused = false;
    const budget = { ...gateway.budget, port: Object.assign(Object.create(port) as typeof port, {
      async admit(input: Parameters<typeof port.admit>[0]) {
        const decision = await port.admit(input);
        if (decision.kind === 'over-budget') allowanceRefused = true;
        if (decision.kind === 'admitted') quotes.set(decision.holdRef, input.quote);
        return decision;
      },
      async markDispatched(holdRef: string, index: number) {
        const ceiling = await attemptCeiling(quotes.get(holdRef));
        refused ||= ceiling === undefined || spent + committed + ceiling > BigInt(allowance.budgetMicros);
        if (refused) throw new SessionTurnRefusal('session_turn_budget_exhausted');
        committed += ceiling!;
        return port.markDispatched(holdRef, index);
      },
    }) };
    const requestId = crypto.randomUUID();
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: request.instructions }, { role: 'user', content: request.task },
      { role: 'user', content: JSON.stringify({ engram_view: request.view }) },
    ];
    if (request.toolResult) {
      const { call, ...output } = request.toolResult;
      messages.push({ role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({ command: call.command, timeout_ms: call.timeoutMs }),
      } }] }, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    }
    const callerAuth = { verify: async () => ({ ok: true as const, cost: { ...cost, correlationId: requestId } }) };
    const outcome = await runRouteJsonFlow({ ...gateway, budget, config: { ...gateway.config, callerAuth } }, {
      authContext: { requestId, method: 'POST', url: 'http://localhost/api/v1/gw/v1/chat/completions', signal },
      model, signal, stream: false, headers: {}, wire: 'openai-chat-completions', body: { model, messages,
        tools: request.tools.map(tool => ({ type: 'function', function: { name: tool.name, parameters: tool.inputSchema } })),
      },
    }).then(result => ({ result }), (error: unknown) => ({ error }));
    const { rows: [usage] } = await db.execute(sql`SELECT input_tokens, output_tokens, cost_micro_usd
      FROM control.cost_ledger WHERE idempotency_key = ${requestId} AND tenant_id = ${cost.tenantId}`);
    if (usage) spent += BigInt(String(usage.cost_micro_usd));
    if (usage) record({ contextTokens: Number(usage.input_tokens), inputTokens: Number(usage.input_tokens),
      outputTokens: Number(usage.output_tokens), estimatedSpendMicros: Number(usage.cost_micro_usd) });
    if (refused) throw new SessionTurnRefusal('session_turn_budget_exhausted');
    // An allowance refusal that left no ledger row never reached a provider: the caller's
    // account/provider quota refused the attempt, so the turn never spent its own allowance.
    if (allowanceRefused && !usage) throw new SessionTurnRefusal('session_turn_quota_exhausted');
    if ('error' in outcome) {
      // The api resolves @sentropic/llm-gateway from its installed package while the fixtures come
      // from the workspace source, so an `instanceof` fails across the two copies; the error's own
      // `kind` survives the package boundary and identifies the refusal either way.
      if ((outcome.error as { kind?: unknown }).kind === 'over-budget') {
        throw new SessionTurnRefusal('session_turn_quota_exhausted');
      }
      throw outcome.error;
    }
    if (!usage) throw new Error('Session turn gateway settlement is unavailable');
    const { message } = (outcome.result.body as OpenAI.Chat.Completions.ChatCompletion).choices[0];
    const [tool, extraTool] = message.tool_calls ?? [];
    if (!tool) return { answer: message.content ?? '' };
    if (extraTool || tool.type !== 'function' || tool.function.name !== 'bash') throw new Error('Expected a single bash call');
    const { command, timeout_ms } = argumentsSchema.parse(JSON.parse(tool.function.arguments));
    return { call: { id: tool.id, command, timeoutMs: timeout_ms } };
  } };
}
