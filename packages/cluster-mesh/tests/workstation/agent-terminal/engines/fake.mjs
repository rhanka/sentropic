import assert from 'node:assert/strict';
import { emit, requesting, result, startup, stream } from './events.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const input = readFileSync(0, 'utf8'), scenario = input.split('Current request:\n\n').at(-1).trim();
const log = value => appendFileSync(process.env.HOME + '/trace', JSON.stringify(value) + '\n');
const argv = process.argv.slice(2), arg = flag => argv[argv.indexOf(flag) + 1];
const path = arg('--mcp-config'), model = arg('--model');
const { stp } = JSON.parse(readFileSync(path)).mcpServers;
log({ socket: stp.env.STP_SOCKET, argv, input, cwd: process.cwd(), files: readdirSync('.'), pid: process.pid, path,
  mode: statSync(path).mode & 0o777, dir: statSync('.').mode & 0o777, env: Object.keys(process.env) });
const delta = text => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
if (scenario === 'silence') { process.on('SIGTERM', () => {}); await wait(60_000); }
if (scenario === 'crash') { console.error('private stderr'); process.exit(7); }
if (scenario === 'empty') process.exit(0);
if (scenario === 'no-bridge') {
  startup(scenario, model, ['mcp__stp__read']);
  await wait(5000);
}

const relay = spawn(stp.command, stp.args, { env: stp.env });
log({ relay: relay.pid });
const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
async function rpc(id, method, params) {
  relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  if (id === undefined) return;
  const frame = JSON.parse((await lines.next()).value);
  assert.equal(frame.jsonrpc, '2.0');
  assert.equal(frame.id, id);
  return frame;
}
const clientInfo = { name: 'claude-code', version: '2.1.358' };
const discovery = await rpc('discover', 'server/discover', { _meta: {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': clientInfo,
} });
assert.equal(discovery.error.code, -32601);
if (scenario === 'before-init') await rpc(2, 'tools/call', { name: 'read', arguments: {} });
const init = await rpc(0, 'initialize', { protocolVersion: '2025-11-25', clientInfo,
  capabilities: { roots: { listChanged: true }, elicitation: { form: {}, url: {} } } });
assert.equal(init.result.protocolVersion, '2025-11-25');
await rpc(undefined, 'notifications/initialized');
const { tools } = (await rpc(1, 'tools/list')).result;
log({ tools, discovery, init });
const names = tools.map(tool => 'mcp__stp__' + tool.name);
const call = async (id, name = 'read', path = 'card') => {
  const tool = { type: 'tool_use', id: 'vendor-id-' + id, name: 'mcp__stp__' + name, input: { path } };
  if (names.includes(tool.name) && !['early', 'repeat', 'late'].includes(scenario)) {
    stream({ type: 'content_block_start', content_block: tool });
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model, content: [tool], stop_reason: 'tool_use' } });
  }
  const { result } = await rpc(id, 'tools/call', { name, arguments: { path }, _meta: { 'claudecode/toolUseId': tool.id } });
  log({ result });
  emit({ type: 'rate_limit_event', rate_limit_info: {} });
  emit({ type: 'user', parent_tool_use_id: null, tool_use_result: result, tool_result_meta: {},
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: result.content }] } });
  requesting();
};
if (scenario === 'early') await call(2);
if (['stream', 'no-init'].includes(scenario)) {
  emit({ type: 'system', subtype: 'ui_invalidate', event: 'ui.render', session_id: 'previous', written_at: '2026-12-24T12:00:00Z' });
  emit({ type: 'meter', bytes: 32 });
  if (scenario === 'no-init') { relay.stdin.end(); process.exit(0); }
}
const idle = { type: 'meter', request_id: 'opaque', tool_count: 0, agent_mode: 'disabled', hook: false,
  permission_request: {}, tool: '', modelUsage: { 'other-model': { inputTokens: 0 } } };
if (scenario === 'zero') emit(idle);
if (scenario === 'early-notice') emit({ type: 'system', subtype: 'notice', detail: { tool_name: 'read' } });
if (scenario === 'early-assistant') emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'early text' }] } });
if (scenario === 'early-stream') delta('early text ');
if (scenario === 'early-result') result(scenario, model, 'early text');
startup(scenario === 'retry' && !existsSync(process.env.HOME + '/continue') ? 'error' : scenario, model, names);
assert.equal((await rpc('future', 'future/unknown', {})).error.code, -32601);
if (scenario === 'zero') emit(idle);
if (scenario === 'stop') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { detached: true });
  log({ child: child.pid });
  delta('Still working ');
  await wait(60_000);
}
if (scenario === 'split') {
  delta('safe ghp_a1B2');
  delta('a1B2'.repeat(7));
}
let answer = scenario === 'split' ? 'safe ghp_' + 'a1B2'.repeat(8) : 'hello world';
if (scenario === 'echo') {
  answer = '[call read {"path":"cards/02.txt"}]';
  delta('[ca');
  delta(answer.slice(3));
}
if (scenario === 'stream') {
  delta('hello ');
  while (!existsSync(process.env.HOME + '/continue')) await wait(10);
  delta('world');
}
if (scenario === 'unknown') await call(2, 'run');
if (scenario === 'outside') await call(2, 'read', '../escape');
if (scenario === 'edit') await call(2, 'edit');
if (scenario === 'end-during-approval') {
  void call(2, 'edit');
  await wait(150);
}
if (['one', 'two', 'repeat', 'stop-hand'].includes(scenario)) {
  emit({ type: 'assistant', message: { model, content: [{ type: 'thinking', thinking: 'private notes', signature: 'private signature' }] } });
  await call(2);
  if (scenario === 'two') await call(3, 'read', 'other');
  if (scenario === 'repeat') await call(2);
}
emit({ type: 'assistant', message: { model: scenario === 'late-model' ? 'other-model' : model, content: [{ type: 'text', text: answer }] } });
result(scenario, model, answer);
if (scenario === 'late') { await wait(40); await call(2); }
relay.stdin.end();
