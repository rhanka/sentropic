import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

const base = dirname(process.argv[2]), argv = process.argv.slice(3);
const setup = readFileSync(base + '/scenario', 'utf8');
const log = event => appendFileSync(base + '/trace', JSON.stringify(event) + '\n');
log({ argv, pid: process.pid, env: Object.keys(process.env), hostCwd: process.cwd() });
const send = event => console.log(JSON.stringify(event));
const notice = (method, params) => send({ method, params });
const threadId = 'thread', turnId = 'turn', keys = { threadId, turnId };
const turn = { id: turnId, items: [], status: 'inProgress', error: null };
const item = (value, stage = 'completed') => notice('item/' + stage, { ...keys, item: value });
const finish = (items = []) => notice('turn/completed', { threadId, turn: { ...turn, items, status: 'completed' } });
const idle = () => notice('ui/render', { tool_count: 0, agent_mode: 'disabled', request_id: 'private', hooks: { active: false, started: 0 } });
const read = { type: 'dynamicToolCall', namespace: null, tool: 'stp_read', id: 'vendor-id', arguments: { path: 'card' } };
let scenario, model;
const request = (id, change = {}) => send({ id, method: 'item/tool/call', params: { ...keys, callId: read.id,
  namespace: null, tool: read.tool, arguments: read.arguments, ...change } });

function answer() {
  const text = scenario === 'echo' ? '[call read {"path":"card"}]' : 'answer from Codex';
  const total = { inputTokens: 12, cachedInputTokens: 4, cacheWriteInputTokens: 0, outputTokens: 8, reasoningOutputTokens: 1, totalTokens: 20 };
  for (const n of [5, 12]) notice('thread/tokenUsage/updated', { ...keys, tokenUsage: { total: { ...total, inputTokens: n }, last: {} } });
  item({ type: 'reasoning', id: 'r', summary: [], content: ['private'] });
  item({ type: 'agentMessage', id: 'comment', text: 'before', phase: 'commentary' });
  for (const delta of [text.slice(0, 3), text.slice(3)]) notice('item/agentMessage/delta', { ...keys, itemId: 'a', delta });
  item({ type: 'agentMessage', id: 'a', text, phase: 'final_answer', memoryCitation: null });
  finish();
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const frame = JSON.parse(line);
  log(frame);
  const { method, id, params, result, error } = frame;
  const reply = result => send({ id, result });
  if (error) { assert.equal(error.code, -32601); continue; }
  if (method === 'initialize') {
    idle();
    send({ method: 'future/start', id: 1, params: {} });
    if (setup === 'early-hook') notice('hook/started', {});
    reply({ codexHome: '/home/stp', platformOs: 'linux' });
  } else if (method === 'initialized') continue;
  else if (method === 'getAuthStatus') reply({ authMethod: setup === 'key' ? 'apikey' : 'chatgpt', authToken: null });
  else if (method === 'thread/start') {
    model = setup === 'different' ? 'other-model' : params.model;
    const thread = { id: threadId, model, modelProvider: 'openai', ephemeral: true, environments: [], path: null, turns: [] };
    reply({ thread, model, modelProvider: 'openai', cwd: '/work', runtimeWorkspaceRoots: [], instructionSources: [],
      approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: setup === 'unsafe' } });
    notice('thread/started', { thread });
    if (setup === 'early') request(0);
  } else if (method === 'experimentalFeature/list') {
    const data = argv.flatMap((arg, i) => arg !== '--disable' ? [] : [{ name: argv[i + 1],
      enabled: ['unified_exec', 'worktrees', 'daemon_updates', setup === 'enabled' && 'shell_tool'].includes(argv[i + 1]) }]);
    reply({ data, nextCursor: null });
  } else if (method === 'mcpServerStatus/list') reply({ data: setup === 'mcp' ? [{}] : [], nextCursor: null });
  else if (method === 'hooks/list') reply({ data: [{ hooks: [], errors: [], warnings: [] }] });
  else if (method === 'plugin/installed') reply({ marketplaces: [], marketplaceLoadErrors: [] });
  else if (method === 'thread/inject_items') reply({});
  else if (method === 'turn/start') {
    scenario = params.input[0].text;
    reply({ turn });
    notice('turn/started', { threadId, turn });
    idle();
    send({ method: 'future/action', id: 'later', params: {} });
    if (scenario === 'crash') { console.error('private'); process.exit(7); }
    if (scenario === 'hang') {
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { detached: true, stdio: 'ignore' });
      log({ child: child.pid });
      child.unref();
    } else if (scenario === 'rerouted') notice('model/rerouted', { ...keys, fromModel: model, toModel: 'other-model' });
    else if (scenario === 'unsafe-policy') notice('thread/settings/updated', { threadId, threadSettings: { model, modelProvider: 'openai',
      approvalPolicy: 'untrusted', approvalsReviewer: 'user', environments: [], cwd: '/work', sandboxPolicy: { type: 'dangerFullAccess' } } });
    else if (scenario === 'new-thread') notice('thread/started', { thread: { id: 'other', parentThreadId: threadId } });
    else if (scenario === 'approval' || scenario === 'nested') {
      if (scenario === 'approval') send({ id: 15, method: 'item/fileChange/requestApproval', params: keys });
      else notice('future', { action: { type: 'mcpToolCall' } });
      answer();
    } else if (scenario === 'embedded') finish([{ type: 'fileChange' }]);
    else if (scenario.startsWith('native ')) item({ type: scenario.slice(7), id: 'x' }, 'started');
    else if (scenario === 'unknown') request(2, { tool: 'stp_run' });
    else if (scenario === 'foreign') request(2, { threadId: 'stranger' });
    else if (scenario === 'namespace') request(2, { namespace: 'mcp' });
    else if (['one', 'edit', 'repeat', 'pending', 'stop-hand'].includes(scenario)) {
      if (scenario === 'edit') read.tool = 'stp_edit';
      item({ ...read, status: 'inProgress' }, 'started');
      request(2);
      if (scenario === 'pending') setTimeout(finish, 100);
    } else answer();
  } else if (method === 'turn/interrupt') {
    // Remain alive until stp reaps the whole group, including detached descendants.
    setTimeout(() => {}, 10000);
  } else if (id === 2 && result) {
    item({ ...read, status: result.success ? 'completed' : 'failed', ...result });
    if (scenario === 'repeat') request(3);
    else answer();
  } else assert.fail('unexpected request');
}
