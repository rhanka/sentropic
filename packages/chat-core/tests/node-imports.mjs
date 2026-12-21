// Run as a fresh Node process against the built package's public exports.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const node = [
  '.',
  './agent',
  './live-document-port',
  './assistant-rounds',
  './runtime/checkpoints', './runtime/checkpoints/checkpointState',
  './runtime/checkpoints/classifier', './runtime/checkpoints/index',
  './runtime/context', './runtime/context/context-entry', './runtime/context/module',
  './runtime/hosts/types', './runtime/state/chat-context', './runtime/state/chatProjection',
  './runtime/state/chatSessionHydration', './runtime/state/sessionList',
  './runtime/stores/localTools', './runtime/utils/chat-run-projection',
  './runtime/utils/chat-steer', './runtime/utils/chat-tool-scope', './runtime/utils/localToolStreamSync',
];
const browser = [
  './runtime',
  './runtime/client/chat-core-host', './runtime/client/replay', './runtime/client/streamHistory',
  './runtime/client/streamHub', './runtime/client/streamTypes', './runtime/client/transport',
  './runtime/comments', './runtime/comments/host', './runtime/comments/state', './runtime/comments/utils',
  './runtime/conversation', './runtime/documents', './runtime/documents/attachmentState',
  './runtime/documents/generatedFileCards', './runtime/hosts/createWebHost',
  './runtime/state/agentsViewMarkers', './runtime/state/chatAttachments', './runtime/state/chatDraft',
  './runtime/state/chatLoopController', './runtime/state/chatSessionRuntime',
  './runtime/state/conversationRuntime', './runtime/utils/model-selection',
];
assert.deepEqual([...node, ...browser].sort(), Object.keys(pkg.exports).sort(), 'Classify every export');

const violations = [];
function forbidden(name) {
  violations.push(name);
  throw new Error(`Node entry accessed ${name}`);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(svelte|@sentropic\/chat-ui)(\/|$)/.test(specifier)) forbidden(specifier);
    return nextResolve(specifier, context);
  },
});
for (const key of [
  'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'HTMLElement', 'Element', 'Node', 'EventSource', 'MutationObserver', 'customElements', 'chrome',
]) {
  Object.defineProperty(globalThis, key, { get: () => forbidden(key) });
}

for (const path of node) await import(pkg.name + path.slice(1));
const core = await import(pkg.name);
assert.equal(typeof (await import(pkg.name + '/agent')).createAgentSession, 'function');
assert.equal(typeof (await import(pkg.name + '/agent')).mapMessages, 'function');
assert.equal(typeof core.runSessionTurn, 'function');
assert.equal(typeof core.ChatRuntime.prototype.consumeToolCalls, 'function');
assert.equal(typeof core.ChatRuntime.prototype.applyContextBudgetGate, 'function');
assert.equal(typeof core.consumePendingSteerMessages, 'function');

// A CLI can install its own adapter before the first store read.
const tools = await import(pkg.name + '/runtime/stores/localTools');
tools.setLocalToolsAdapter({ id: 'cli', sendMessage: async () => ({ ok: true, result: 42 }) });
const statuses = [];
const stop = tools.localToolsStore.subscribe(({ available, executions }) => {
  assert.equal(available, true);
  statuses.push(executions.example?.status);
});
assert.equal(await tools.executeLocalTool('example', 'ls', {}), 42);
stop();
assert.deepEqual(statuses, [undefined, 'executing', 'completed']);
assert.deepEqual(violations, [], 'Even caught UI access is forbidden');
