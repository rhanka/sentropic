import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { exchange, lifetime } from './program.js';
import { findProgram } from '../../local/module-process.js';
import { inside } from '../hands/folder.js';
import { tokens } from '../session/agent.js';
import { openBridge } from './bridge.js';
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
    return { state: 'ready', note: 'installed, stp tools available. Pinned ID. Login and managed policy unchecked.',
      run: turn => launch(file, childEnv, turn, env) };
  },
};

function flags(turn: Turn, config: string) {
  // Keep --include-hook-events so even a managed hook is visible and stops the turn.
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
  const life = lifetime(turn);
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  try {
    mkdirSync(cwd, { mode: 0o700 });
    bridge = await openBridge(dir, turn, life.signal, life.fail);
    return await exchange(life, {
      file, args: flags(turn, bridge.config), cwd, env: { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(turn.maxTokens) },
      start(stdin, pid) { bridge!.bind(pid); stdin.end(input); },
      revoke: bridge.revoke, ...claudeEvents(turn, bridge),
    });
  } finally {
    life.close();
    try { await bridge?.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
