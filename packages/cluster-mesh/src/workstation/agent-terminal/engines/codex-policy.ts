import { activity, record } from './bridge.js';
import { disabled, work } from './codex-box.js';
import { observed, type Turn } from './turn.js';

type Fields = Record<string, unknown>;
const empty = (value: unknown) => Array.isArray(value) && !value.length;
export const client = { clientInfo: { name: 'stp', version: '1.0.0' },
  capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true } };
export const authStatus = { includeToken: false, refreshToken: false };

export function threadStart(model: string, system: string, tools: Turn['tools']) {
  return { model, modelProvider: 'openai', allowProviderModelFallback: false, cwd: work, ephemeral: true,
    approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', environments: [], runtimeWorkspaceRoots: [],
    baseInstructions: system + '\nUse only the stp_ functions. No native tools, hooks, delegation or web access.',
    dynamicTools: tools.map(tool => ({ ...tool, type: 'function', name: 'stp_' + tool.name })) };
}

export function historyItems(history: Turn['linkedHistory']) {
  const items: object[] = [];
  for (const { role, content } of history) {
    const text = (value: string) => items.push({ type: 'message', role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: value }] });
    if (typeof content === 'string') text(content);
    else for (const block of content) {
      if (block.type === 'text') text(block.text);
      if (block.type === 'tool_use') items.push({ type: 'function_call', name: 'stp_' + block.name,
        arguments: JSON.stringify(block.input), call_id: block.id });
      if (block.type === 'tool_result') items.push({ type: 'function_call_output', call_id: block.tool_use_id,
        output: block.is_error ? 'Error: ' + block.content : block.content });
    }
  }
  return items;
}

export function verifySettings(turn: Turn, result: Fields, updated = false) {
  observed(turn, result.model);
  const sandbox = updated ? result.sandboxPolicy : result.sandbox;
  if (result.modelProvider !== 'openai' || result.cwd !== work || result.approvalPolicy !== 'untrusted'
    || (updated && !empty(result.environments))
    || result.approvalsReviewer !== 'user' || !record(sandbox) || sandbox.type !== 'readOnly' || sandbox.networkAccess !== false)
    throw new Error('Codex did not keep the requested provider and read-only permissions.');
}

export function verifyThread(turn: Turn, result: Fields) {
  verifySettings(turn, result);
  const { thread } = result;
  if (!record(thread) || typeof thread.id !== 'string' || !thread.id || thread.ephemeral !== true
    || thread.path != null || thread.parentThreadId != null || thread.forkedFromId != null || !empty(thread.turns)
    || !empty(thread.environments) || !empty(result.runtimeWorkspaceRoots) || !empty(result.instructionSources)
    || thread.modelProvider !== 'openai')
    throw new Error('Codex did not start a private, read-only thread under stp control.');
  if (thread.model != null) observed(turn, thread.model);
  return thread.id;
}

// These three switches still report enabled in 0.177.1. They are why the outer sandbox is mandatory.
const mustBeOff = disabled.filter(name => !['unified_exec', 'worktrees', 'daemon_updates'].includes(name));
export const inventory = [
  { method: 'experimentalFeature/list', check: ({ data, nextCursor }: Fields) => !nextCursor && Array.isArray(data)
    && mustBeOff.every(name => data.some(item => item.name === name && item.enabled === false)) },
  { method: 'mcpServerStatus/list', check: ({ data, nextCursor }: Fields) => !nextCursor && empty(data) },
  { method: 'hooks/list', check: ({ data }: Fields) => Array.isArray(data) && data.length > 0
    && data.every(row => empty(row.hooks) && empty(row.errors) && empty(row.warnings)) },
  { method: 'plugin/installed', check: ({ marketplaces, marketplaceLoadErrors }: Fields) => empty(marketplaces) && empty(marketplaceLoadErrors) },
];

export const native = /commandExecution|terminalInteraction|fileChange|patchUpdated|webSearch|image(?:View|Generation)|mcp(?:ToolCall|Server)|collabAgent|subAgent|hook|autoApproval|requestApproval|requestUserInput|applyPatch|execCommand|memoryCitation|compact|command\/exec|process\/|turn\/diff|thread\/(?:environment|realtime)|fs\/changed/i;

// Inspect only event structure, never text from a model or a tool.
export function checkNotice(value: unknown, turn: Turn) {
  if (Array.isArray(value)) { for (const item of value) checkNotice(item, turn); return; }
  if (!record(value)) return;
  for (const [key, field] of Object.entries(value)) {
    if (!activity(field)) continue;
    if (native.test(key) || /^(?:tool|tool_name|toolName|pluginId|permission_request)$/.test(key)
      || (key === 'type' && typeof field === 'string' && (native.test(field) || /_call$/.test(field))))
      throw new Error('Codex reported native activity outside the stp tools.');
    if (key === 'model' || key === 'modelId' || key === 'toModel') observed(turn, field);
    checkNotice(field, turn);
  }
}
