const builtinNames = ['agents-md', 'privacy', 'plugin-authoring', 'flag-gate', 'flag', 'verbs'];
export const emit = event => console.log(JSON.stringify({ session_id: 'test', uuid: 'fictional', ...event }));
export const stream = event => emit({ type: 'stream_event', parent_tool_use_id: null, event });
export const requesting = () => emit({ type: 'system', subtype: 'status', status: 'requesting' });

export function result(scenario, model, answer) {
  const stats = { spawned: 0, requested: { background: 0, foreground: 0, unset: 0 }, started_in_background: 0,
    max_depth: 0, spawned_by_subagents: 0, completed: 0, failed: 0, killed: { parent: 0, user: 0, system: 0 },
    refused: { depth_limit: 0, concurrency_limit: 0, budget: 0 }, by_type: {} };
  if (scenario === 'agent-stats') stats.requested.foreground = 1;
  if (scenario === 'agent-list') stats.by_type.worker = [0];
  if (scenario === 'agent-string') stats.by_type.worker = { name: 'reader' };
  if (scenario === 'idle') stats.by_type.worker = { active: true, delta: -1, name: '', tasks: [] };
  const costUSD = 0.013074200000000001;
  const modelUsage = { [model]: { canonicalModel: model, provider: 'anthropic', costBasis: 'tokens',
    inputTokens: 7, outputTokens: 2, cacheReadInputTokens: 0, costUSD } };
  if (['zero', 'other-usage'].includes(scenario)) modelUsage['other-model'] = {
    canonicalModel: 'other-model', provider: 'anthropic', inputTokens: 0, outputTokens: Number(scenario === 'other-usage'), costUSD: 0 };
  emit({ type: 'result', subtype: 'success', is_error: false, result: answer, permission_denials: [],
    terminal_reason: 'end_turn', safety_stops: 0, subagent_stats: stats, modelUsage, model_usage_since_last_result: modelUsage,
    credential_expires_at: '2099-03-17T10:12:13Z', queued_turn_count: 0, begun_message_ids: ['synthetic'],
    num_turns: 1, total_cost_usd: costUSD, usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 0 } });
}

export function startup(scenario, model, names) {
  const plugins = builtinNames.map(suffix => {
    const name = 'cc-plugin-' + suffix;
    return { name, path: 'builtin', source: name + '@builtin' };
  });
  const init = { type: 'system', subtype: 'init', model, tools: names, plugins, skills: [],
    apiKeySource: 'none', permissionMode: 'default', claude_code_version: '2.1.358',
    mcp_servers: [{ name: 'stp', status: 'connected', source: 'dynamic' }] };
  if (scenario === 'intruder') names.push('Bash');
  if (scenario === 'missing') names.pop();
  if (scenario === 'server') init.mcp_servers.push({ name: 'extra', status: 'connected' });
  if (scenario === 'plugin') plugins.push({ name: 'extra' });
  if (scenario === 'plugin-path') plugins[0].path = '/external';
  if (scenario === 'plugin-source') plugins[0].source = plugins[1].source;
  if (scenario === 'plugin-name') plugins[0] = { name: 'other', path: 'builtin', source: 'other@builtin' };
  if (scenario === 'plugin-extra') plugins[0].command = 'other';
  if (scenario === 'hook') init.hooks = ['PreToolUse'];
  if (scenario === 'skill') init.skills = ['external'];
  if (scenario === 'mode') init.permissionMode = 'bypassPermissions';
  if (scenario === 'key') init.apiKeySource = 'ANTHROPIC_API_KEY';
  if (scenario === 'unreported-key') delete init.apiKeySource;
  if (scenario === 'different') init.model = 'other-model';
  emit(init);
  requesting();
  stream({ type: 'message_start', message: { model, content: [] } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  emit({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 15, estimated_tokens_delta: 3 });
  const events = {
    'hook-event': { type: 'system', subtype: 'hook_started' },
    permission: { type: 'control_request', request: { subtype: 'can_use_tool', tool_name: 'read' } },
    compact: { type: 'system', subtype: 'status', status: 'compacting' },
    task: { type: 'system', subtype: 'task_started', task_id: 'task' },
    parent: { type: 'assistant', parent_tool_use_id: 'other', message: { model, content: [] } },
    'notice-model': { type: 'system', subtype: 'notice', model: 'other-model' },
    'notice-tool': { type: 'system', subtype: 'notice', detail: { tool_name: 'read' } },
    'stream-tool': { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Bash' } } },
    error: { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'private\nerror' },
  };
  if (Object.hasOwn(events, scenario)) emit(events[scenario]);
  if (scenario === 'notices') {
    emit({ type: 'system', subtype: 'latency', ms: 20 });
    emit({ type: 'meter', bytes: 256 });
    stream({ type: 'latency', ms: 10 });
  }
}
