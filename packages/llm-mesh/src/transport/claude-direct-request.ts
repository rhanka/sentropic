import { getModelProfile } from '../catalog.js';
import type { StreamRequest } from '../generation.js';
import type { MessageContent } from '../messages.js';

const invalid = () => new Error('Unsupported Claude Messages request');
const toolName = (name: string) => {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(name)) throw invalid();
  return name;
};

type Block = Record<string, unknown>;
function blocks(content: MessageContent, allowImage: boolean): Block[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return content.map((part) => {
    if (part.type === 'text' && typeof part.text === 'string' && part.text) return { type: 'text', text: part.text };
    if (allowImage && part.type === 'image' && part.data && !part.url
      && /^image\/(jpeg|png|gif|webp)$/.test(part.mediaType ?? '')) {
      return { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } };
    }
    throw invalid();
  });
}

/** Project only documented wire fields. Never spread request/auth metadata. */
export function claudeDirectBody(request: StreamRequest, stream: boolean): string {
  const { modelId: model, reasoning, toolChoice: choice, parallelToolCalls: parallel } = request;
  const maxTokens = request.maxOutputTokens ?? 4096;
  if (!model || !getModelProfile('anthropic', model)
    || (request.providerId !== undefined && request.providerId !== 'anthropic')
    || request.model !== undefined || !Number.isSafeInteger(maxTokens) || maxTokens < 1
    || [request.temperature, request.topP, request.providerOptions, request.previousResponseId,
      reasoning?.summary, reasoning?.budgetTokens, reasoning?.enabled].some(v => v !== undefined)
    || (request.responseFormat && request.responseFormat.type !== 'text')) throw invalid();
  const effort = reasoning?.effort;
  if (reasoning && (!effort || !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort))) throw invalid();
  const tools = request.tools?.map(tool => ({
    name: toolName(tool.name), description: tool.description, input_schema: tool.inputSchema, strict: tool.strict,
  }));
  if (tools && new Set(tools.map(tool => tool.name)).size !== tools.length) throw invalid();
  if ((choice || parallel !== undefined) && !tools?.length) throw invalid();
  if (typeof choice === 'object' && !tools?.some(tool => tool.name === choice.name)) throw invalid();
  const toolChoice = typeof choice === 'object'
    ? { type: 'tool', name: choice.name }
    : { type: choice === 'required' ? 'any' : choice ?? 'auto' };

  const system: Block[] = [];
  const messages: { role: 'assistant' | 'user'; content: Block[] }[] = [];
  const pending = new Map<string, { id: string; name: string }>();
  for (const message of request.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      if (messages.length) throw invalid();
      system.push(...blocks(message.content, false));
    } else if (message.role === 'tool') {
      const result = message.toolResult;
      const call = pending.get(result.toolCallId);
      if (!call || (result.providerCallId && result.providerCallId !== call.id)
        || (result.name && result.name !== call.name) || result.content !== undefined) throw invalid();
      pending.delete(result.toolCallId);
      const content = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
      if (content === undefined) throw invalid();
      const block = { type: 'tool_result', tool_use_id: call.id, content, is_error: result.isError };
      const last = messages.at(-1);
      if (last?.role === 'user') last.content.push(block);
      else messages.push({ role: 'user', content: [block] });
    } else {
      if (pending.size) throw invalid();
      const content = blocks(message.content, message.role === 'user');
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) {
          const id = call.providerCallId ?? call.toolCallId;
          if (!id || pending.has(call.toolCallId)) throw invalid();
          const input = JSON.parse(call.argumentsText);
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
          pending.set(call.toolCallId, { id, name: call.name });
          content.push({ type: 'tool_use', id, name: toolName(call.name), input });
        }
      }
      if (!content.length) throw invalid();
      messages.push({ role: message.role, content });
    }
  }
  if (pending.size || messages[0]?.role !== 'user' || messages.at(-1)?.role !== 'user') throw invalid();
  return JSON.stringify({
    model, max_tokens: maxTokens, messages, stream,
    ...(system.length ? { system } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(choice || parallel !== undefined ? { tool_choice: {
      ...toolChoice, ...(parallel !== undefined && choice !== 'none' ? { disable_parallel_tool_use: !parallel } : {}),
    } } : {}),
    ...(effort ? { output_config: { effort } } : {}),
  });
}
