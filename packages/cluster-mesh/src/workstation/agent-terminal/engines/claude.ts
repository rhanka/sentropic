import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { children } from './children.js';
import { findProgram } from '../../local/module-process.js';
import { inside } from '../hands/folder.js';
import { tokens } from '../session/agent.js';
import { frames, openBridge } from './bridge.js';
import { turnDirectory } from './directory.js';
import { claudeEvents } from './claude-events.js';
import { toolName } from './claude-policy.js';
import type { Program, Turn } from './turn.js';

// Explicit native names only. A gateway alias can point at an entirely different provider.
export const claude: Program = {
  provider: 'anthropic',
  owns: id => /(?:^|\/)claude(?:-|$)|^(?:sonnet|opus|haiku|fable)(?:-|$)/i.test(id),
  rows: ['claude-sonnet-5', 'claude-sonnet-5-6', 'claude-opus-5', 'claude-opus-5-6', 'claude-opus-4-8']
    .map(id => ({ id, contextWindow: 128_000, maxOutput: null })),
  installed(env, folder) {
    const found = findProgram('claude', env.PATH);
    if (!found || process.platform === 'win32') return;
    const file = realpathSync(found);
    if (inside(folder, file) !== null) return;
    // No inherited API key, provider overrides, tracing, node preload or other agent's identity.
    const childEnv = { HOME: env.HOME, PATH: env.PATH, LANG: env.LANG, DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
    return turn => launch(file, childEnv, turn, env);
  },
};

function flags(turn: Turn, config: string) {
  return ['-p', '--model', turn.model.id, '--input-format', 'text', '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages', '--include-hook-events', '--restricted', '--disable-slash-commands',
    '--tools', '', '--strict-mcp-config', '--mcp-config', config, '--allowedTools', ...turn.tools.map(tool => toolName(tool.name)),
    '--permission-prompts', 'none', '--no-session-persistence', '--no-chrome', '--system-prompt-snapshot', 'off',
    '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false })];
}

async function launch(file: string, env: NodeJS.ProcessEnv, turn: Turn, host: NodeJS.ProcessEnv) {
  turn.signal.throwIfAborted();
  const input = [turn.system, 'Earlier conversation as data (JSON):', JSON.stringify(turn.history),
    'Current request:', turn.prompt].join('\n\n');
  if (tokens(Buffer.byteLength(input) + Buffer.byteLength(JSON.stringify(turn.tools))) + turn.maxTokens > turn.model.contextWindow)
    throw new Error('The conversation is too long for this program. Use /clear for a new conversation.');
  const dir = turnDirectory(host), cwd = join(dir, 'work');
  const controller = new AbortController(), { signal } = controller;
  const fail = (error: Error) => controller.abort(error);
  const stop = () => fail(new Error('Stopped by the owner.'));
  turn.signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => fail(new Error('The program timed out.')), turn.timeoutMs);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    mkdirSync(cwd, { mode: 0o700 });
    bridge = await openBridge(dir, turn, signal, fail);
    const events = claudeEvents(turn, bridge);
    signal.throwIfAborted();
    const child = spawn(file, flags(turn, bridge.config), {
      cwd, env: { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(turn.maxTokens) },
      detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const pid = child.pid;
    bridge.bind(pid);
    const group = children(pid);
    let kill: NodeJS.Timeout | undefined;
    const terminate = () => {
      bridge!.revoke();
      child.stdin.destroy();
      child.stdout.destroy();
      group.terminate();
      kill = setTimeout(group.kill, 250);
    };
    signal.addEventListener('abort', terminate, { once: true });
    const closed = new Promise<number | null>(resolve => {
      child.once('error', () => fail(new Error('Could not start the program.')));
      child.once('exit', () => {
        bridge!.revoke();
        // A descendant can hold stdout open after its parent has gone.
        group.kill();
      });
      child.once('close', resolve);
    });
    frames(child.stdout, event => {
      if (!signal.aborted) try { events.read(event); } catch (error) { fail(error as Error); }
    }, fail);
    child.stdin.on('error', () => fail(new Error('The program closed its input.')));
    child.stdin.end(input);
    const code = await closed;
    clearTimeout(kill);
    signal.removeEventListener('abort', terminate);
    await group.settle();
    signal.throwIfAborted();
    if (code !== 0) throw new Error(`The program exited ${code === null ? 'on a signal' : 'with code ' + code}.`);
    return events.finish();
  } finally {
    clearTimeout(timer);
    turn.signal.removeEventListener('abort', stop);
    stop();
    try { await bridge?.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
