import type { SessionTurnPorts } from '@sentropic/chat-core';
import { GatewayError, runRouteJsonFlow, type CostContext, type GatewayBudgetOptions, type RouteFlowDeps } from '@sentropic/llm-gateway';
import { sql } from 'drizzle-orm';
import type OpenAI from 'openai';
import { z } from 'zod';
import { db } from '../../db/client';

const argumentsSchema = z.strictObject({ command: z.string(), timeout_ms: z.number().int().positive() });

export function createSessionTurnModel(
  model: string, gateway: RouteFlowDeps & { budget: GatewayBudgetOptions & { defaultOutputTokens: number } }, cost: CostContext,
): SessionTurnPorts['model'] {
  return { async generate(request, signal, record) {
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
    const outcome = await runRouteJsonFlow({ ...gateway, config: { ...gateway.config, callerAuth } }, {
      authContext: { requestId, method: 'POST', url: 'http://localhost/api/v1/gw/v1/chat/completions', signal },
      model, signal, stream: false, headers: {}, wire: 'openai-chat-completions', body: { model, messages,
        tools: request.tools.map(tool => ({ type: 'function', function: { name: tool.name, parameters: tool.inputSchema } })),
      },
    }).then(result => ({ result }), (error: unknown) => ({ error }));
    const { rows: [usage] } = await db.execute(sql`SELECT input_tokens, output_tokens, cost_micro_usd
      FROM control.cost_ledger WHERE idempotency_key = ${requestId} AND tenant_id = ${cost.tenantId}`);
    if (usage) record({ contextTokens: Number(usage.input_tokens), inputTokens: Number(usage.input_tokens),
      outputTokens: Number(usage.output_tokens), estimatedSpendMicros: Number(usage.cost_micro_usd) });
    if ('error' in outcome) {
      if (outcome.error instanceof GatewayError && outcome.error.kind === 'over-budget') return { exhausted: true };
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
