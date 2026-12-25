import { activity, record } from './bridge.js';
import type { Turn } from './turn.js';

export const toolName = (name: string) => 'mcp__stp__' + name;
export const empty = (list: unknown) => list === undefined || (Array.isArray(list) && !list.length);
type Event = Record<string, unknown>;

// Boolean settings inside the counter groups do not measure delegation.
export const subagentWork = (value: unknown) => activity(value, false);

// A catalog entry can carry model metadata and limits even with all measurements at zero.
export function usedModels(usage: Event, observe: (model: unknown) => void) {
  for (const [model, detail] of Object.entries(usage)) {
    const used = record(detail) ? Object.entries(detail).some(([key, value]) =>
      !/^(canonicalModel|provider|costBasis|contextWindow|maxOutputTokens)$/.test(key) && activity(value)) : activity(detail);
    if (used) observe(model);
  }
}

function builtin(plugin: unknown) {
  return record(plugin) && Object.keys(plugin).length === 3 && typeof plugin.name === 'string'
    && /^cc-plugin-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plugin.name)
    && plugin.path === 'builtin' && plugin.source === plugin.name + '@builtin';
}

export function inventory(event: Event, turn: Turn) {
  const expected = turn.tools.map(tool => toolName(tool.name)).sort();
  const { tools, mcp_servers: servers, plugins } = event;
  if (!Array.isArray(tools) || !tools.every(name => typeof name === 'string')
    || JSON.stringify([...tools].sort()) !== JSON.stringify(expected)) throw new Error('The program did not start with exactly the stp tools.');
  if (!Array.isArray(servers) || servers.length !== 1 || servers[0]?.name !== 'stp' || servers[0]?.status !== 'connected')
    throw new Error('The program must connect only to the stp tool server. Check its managed server settings.');
  if (!empty(event.hooks) || !empty(event.skills)) throw new Error('The program loaded hooks or skills.');
  if (plugins !== undefined && (!Array.isArray(plugins) || !plugins.every(builtin)))
    throw new Error('The program loaded a plugin that stp could not verify as built in.');
  if (turn.scheduled && event.apiKeySource === undefined) throw new Error('The program did not report its API key source.');
  if (event.apiKeySource !== undefined && event.apiKeySource !== 'none') throw new Error('The program reported an API key source. Check its login.');
  if (event.permissionMode !== undefined && event.permissionMode !== 'default') throw new Error('The program changed its permission mode.');
}

// Inspect event structure, never words inside an answer, tool inputs or results.
export function checkActivity(event: Event, observe: (model: unknown) => void) {
  if (event.model !== undefined) observe(event.model);
  if (event.model_id !== undefined) observe(event.model_id);
  const labels = [event.type, event.subtype, event.status, event.stop_reason === 'tool_use' ? '' : event.stop_reason].join(' ');
  if (activity(event.parent_tool_use_id) || activity(event.agent_id) || /sub.?agent|\bagent\b|\bagent_|task_/i.test(labels))
    throw new Error('The program started another agent.');
  if (/hook/i.test(labels) || activity(event.hook_id)) throw new Error('The program ran a hook.');
  if (/compact/i.test(labels) || activity(event.compact_metadata)) throw new Error('The program tried to shorten the conversation.');
  if (/permission|control_request|elicitation/i.test(labels) || activity(event.permission_request))
    throw new Error('The program asked for permission outside stp.');
  if (/error|failed/i.test(labels) || event.is_error || event.error) throw new Error('The program reported a failure.');
  if (/tool/i.test(labels) || activity(event.tool_name) || activity(event.tool_use_id) || activity(event.tool))
    throw new Error('The program reported tool activity that stp could not verify.');
}

/** Unknown notices can carry nested control requests. Only count them if they are informational. */
export function checkNotice(value: unknown, observe: (model: unknown) => void): void {
  if (Array.isArray(value)) return value.forEach(item => checkNotice(item, observe));
  if (!record(value)) return;
  checkActivity(value, observe);
  for (const [key, field] of Object.entries(value)) {
    if (field == null) continue;
    if (/tool|permission|hook|compact|agent|^task_|^request$/i.test(key) && activity(field))
      throw new Error('The program reported an action outside the stp tools.');
    if (/^(?:new_|target_)?model_?id$|^(?:new|target)_model$/i.test(key)) observe(field);
    if (key === 'modelUsage' && record(field)) { usedModels(field, observe); continue; }
    checkNotice(field, observe);
  }
}
