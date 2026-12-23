// Five sample home folders, all temporary. No real CLI configuration is read or written.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEMORY_COMMANDS, runMemoryCommand } from '../../src/memory-host/cli.js';
import { changeAttachment, createAttachCommands, hookCommand, runAttachCommand } from '../../src/memory-host/attach/index.js';

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const theirs = { type: 'command', command: '/opt/other/hook.sh', timeout: 9 };
const groups = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [theirs] }], Stop: [{ hooks: [theirs] }], PreToolUse: [] } };
/** For each CLI: its file, and what another tool already has in it. */
const SAMPLES = {
  claude: ['.claude/settings.json', json({ model: 'opus', env: { API_KEY: 'do-not-show' }, ...groups, theme: 'dark' })],
  codex: ['.codex/hooks.json', json(groups)],
  muse: ['.config/muse/settings.json', json({ theme: 'x', ...groups })],
  vibe: ['.vibe/hooks.toml', '# mine\n[[hooks]]\nname = "lint"\ntype = "post_tool"\ncommand = "make lint"\n'],
  agy: ['.gemini/config/hooks.json', json({ other: { Stop: [theirs] } })],
} as const;
type Cli = keyof typeof SAMPLES;
const CLIS = Object.keys(SAMPLES) as Cli[];

let home: string;
const fileOf = (cli: Cli): string => join(home, SAMPLES[cli][0]);
const read = (cli: Cli): string => readFileSync(fileOf(cli), 'utf8');
const change = (mode: 'attach' | 'detach', apply = true, clis: readonly string[] = CLIS) =>
  changeAttachment(mode, clis, { home, env: {} }, { apply, clock: () => new Date('2026-12-22T10:00:00.000Z') });
/** Every path, mode and content below the home folder. */
const picture = (folder = home): unknown[] => readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).map((entry) => {
  const path = join(folder, entry.name);
  return entry.isDirectory() ? [entry.name, picture(path)] : [entry.name, statSync(path).mode, statSync(path).mtimeMs, readFileSync(path, 'utf8')];
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'memory-attach-'));
  for (const [name, text] of Object.values(SAMPLES)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text, { mode: 0o640 });
    chmodSync(join(home, name), 0o640);
  }
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('memory attach', () => {
  it('writes nothing without --apply', () => {
    const before = picture();
    expect(change('attach', false).map(({ state }) => state)).toEqual(CLIS.map(() => 'planned'));
    expect(picture()).toEqual(before);
  });

  it.each(CLIS)('adds its entries to %s, keeps the others, and changes nothing the second time', (cli) => {
    const [first] = change('attach', true, [cli]);
    expect(first!.state).toBe('changed');
    expect(readFileSync(first!.backup!, 'utf8')).toBe(SAMPLES[cli][1]);
    expect([statSync(first!.backup!).mode & 0o777, statSync(fileOf(cli)).mode & 0o777]).toEqual([0o640, 0o640]);
    expect(read(cli)).toContain(cli === 'vibe' ? 'command = "make lint"' : '/opt/other/hook.sh');
    const before = picture();
    expect(change('attach', true, [cli])).toMatchObject([{ state: 'unchanged' }]);
    expect(picture()).toEqual(before);
  });

  it.each(CLIS)('detach gives %s back as it was, and does nothing more the second time', (cli) => {
    change('attach', true, [cli]);
    expect(change('detach', true, [cli])).toMatchObject([{ state: 'changed' }]);
    expect(read(cli)).toBe(SAMPLES[cli][1]);
    const before = picture();
    expect(change('detach', true, [cli])).toMatchObject([{ state: 'unchanged' }]);
    expect(picture()).toEqual(before);
  });

  it('puts its entries after those of the other tools, whose position does not change', () => {
    change('attach');
    const { hooks } = JSON.parse(read('codex')) as { hooks: Record<string, unknown[]> };
    expect(hooks.SessionStart![0]).toEqual(groups.hooks.SessionStart[0]);
    expect(hooks.SessionStart![1]).toEqual({ hooks: [{ type: 'command', command: hookCommand('codex'), timeout: 5, additionalContextLimit: 4_000 }] });
    expect(Object.keys(hooks)).toEqual(['SessionStart', 'Stop', 'PreToolUse', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd']);
  });

  it('keeps the hooks another tool added after it, in both directions', () => {
    change('attach');
    const file = JSON.parse(read('claude')) as { hooks: Record<string, { hooks: unknown[] }[]> };
    file.hooks.Stop!.push({ hooks: [{ type: 'command', command: 'later' }] });
    file.hooks.Stop![1]!.hooks.push({ type: 'command', command: 'same group' });
    writeFileSync(fileOf('claude'), json(file));
    expect(change('attach', true, ['claude'])).toMatchObject([{ state: 'unchanged' }]);
    change('detach');
    expect((JSON.parse(read('claude')) as typeof file).hooks.Stop).toEqual([{ hooks: [theirs] }, { hooks: [{ type: 'command', command: 'same group' }] }, { hooks: [{ type: 'command', command: 'later' }] }]);
  });

  it('leaves the entry of another CLI in the same file', () => {
    const file = JSON.parse(SAMPLES.claude[1]) as { hooks: Record<string, unknown[]> };
    const foreign = { hooks: [{ type: 'command', command: hookCommand('codex') }] };
    file.hooks.Stop!.push(foreign);
    writeFileSync(fileOf('claude'), json(file));
    change('attach', true, ['claude']);
    expect((JSON.parse(read('claude')) as typeof file).hooks.Stop).toContainEqual(foreign);
    change('detach', true, ['claude']);
    expect(read('claude')).toBe(json(file));
  });

  it('writes a one-line file with an indent, and keeps its exact bytes in the backup', () => {
    const line = JSON.stringify(JSON.parse(SAMPLES.claude[1]));
    writeFileSync(fileOf('claude'), line);
    const [outcome] = change('attach', true, ['claude']);
    expect(readFileSync(outcome!.backup!, 'utf8')).toBe(line);
    change('detach', true, ['claude']);
    expect(read('claude')).toBe(SAMPLES.claude[1]);
  });

  it('uses the frozen command, without a version', () => {
    expect(hookCommand('codex')).toBe('"$HOME/.local/share/sentropic/mesh/node" "$HOME/.local/share/sentropic/mesh/bin/cluster-mesh" memory hook --cli codex');
    change('attach');
    for (const cli of CLIS) expect(read(cli)).toContain(cli === 'vibe' ? hookCommand(cli) : JSON.stringify(hookCommand(cli)).slice(1, -1));
  });

  it('writes the exact entries of agy and Vibe', () => {
    change('attach');
    const handler = { type: 'command', command: hookCommand('agy'), timeout: 5 };
    expect(JSON.parse(read('agy'))).toEqual({ other: { Stop: [theirs] }, 'sentropic-memory': { SessionStart: [handler], PreInvocation: [handler], Stop: [handler] } });
    const own = read('vibe').slice(SAMPLES.vibe[1].length).split('\n').filter((line) => /^(type|match)/.test(line));
    expect(own).toEqual(['type = "session_start"', 'type = "pre_agent"', 'type = "post_tool"', "match = 're:ask_user_question|cron'", 'type = "post_agent"', 'type = "session_end"']);
  });

  it('starts a file that does not exist, private, and skips a CLI that is not installed', () => {
    rmSync(fileOf('codex'));
    rmSync(join(home, '.vibe'), { recursive: true });
    expect(change('attach', true, ['codex', 'vibe']).map(({ state, backup }) => [state, backup])).toEqual([['changed', undefined], ['absent', undefined]]);
    expect(statSync(fileOf('codex')).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).not.toContain('.vibe');
  });

  it('follows a link to the real file and leaves the link', () => {
    const real = join(home, 'dotfiles.json');
    writeFileSync(real, SAMPLES.claude[1]);
    rmSync(fileOf('claude'));
    symlinkSync(real, fileOf('claude'));
    expect(change('attach', true, ['claude'])).toMatchObject([{ state: 'changed' }]);
    expect(lstatSync(fileOf('claude')).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toContain('memory hook --cli claude');
  });

  it.each([
    ['claude', '{ "hooks": '], ['claude', '[]'], ['claude', '{ "hooks": [] }'], ['codex', '{ "hooks": { "Stop": [{ "command": "x" }] } }'], ['agy', 'null'],
    ['vibe', 'hooks = [{ name = "a" }]\n'], ['vibe', '# <<< sentropic-memory\n'], ['vibe', '[[hooks]]\nname = "sentropic-memory-stop"\n'],
  ] as const)('refuses to touch a file of %s it cannot understand: %s', (cli, text) => {
    writeFileSync(fileOf(cli), text);
    const before = picture();
    expect(change('attach', true, [cli])).toMatchObject([{ state: 'refused' }]);
    expect(picture()).toEqual(before);
  });

  it('goes to the folder the CLI was told to use', () => {
    const moved = join(home, 'moved');
    mkdirSync(moved);
    changeAttachment('attach', ['codex', 'vibe', 'claude'], { home, env: { CODEX_HOME: moved, VIBE_HOME: moved, CLAUDE_CONFIG_DIR: moved } }, { apply: true });
    expect(readdirSync(moved).sort()).toEqual(['hooks.json', 'hooks.toml', 'settings.json']);
    expect(read('codex')).toBe(SAMPLES.codex[1]);
  });
});

describe('OpenCode', () => {
  const file = (): string => join(home, '.config', 'opencode', 'plugins', 'sentropic-memory.js');

  it('gets its plugin file, and loses only that one', () => {
    expect(change('attach', true, ['opencode'])).toMatchObject([{ state: 'absent' }]);
    mkdirSync(join(home, '.config', 'opencode', 'plugins'), { recursive: true });
    writeFileSync(join(dirname(file()), 'mine.js'), '// mine');
    expect(change('attach', false, ['opencode'])).toMatchObject([{ state: 'planned' }]);
    expect(readdirSync(dirname(file()))).toEqual(['mine.js']);
    expect(change('attach', true, ['opencode'])).toMatchObject([{ state: 'changed' }]);
    expect(readFileSync(file(), 'utf8')).toBe(readFileSync(new URL('../../assets/memory-host/opencode-plugin.js', import.meta.url), 'utf8'));
    expect(change('attach', true, ['opencode'])).toMatchObject([{ state: 'unchanged' }]);
    expect(change('detach', true, ['opencode'])).toMatchObject([{ state: 'changed' }]);
    expect(change('detach', true, ['opencode'])).toMatchObject([{ state: 'unchanged' }]);
    expect(readdirSync(dirname(file())).filter((name) => name.endsWith('.js'))).toEqual(['mine.js']);
  });

  it('refuses a file of that name that is not its own', () => {
    mkdirSync(dirname(file()), { recursive: true });
    writeFileSync(file(), '// something else');
    for (const mode of ['attach', 'detach'] as const) expect(change(mode, true, ['opencode'])).toMatchObject([{ state: 'refused' }]);
    expect(readFileSync(file(), 'utf8')).toBe('// something else');
  });
});

describe('the attach command', () => {
  const run = (mode: 'attach' | 'detach', ...args: string[]): { code: number; text: string } => {
    const lines: string[] = [];
    const print = (line: string): void => { lines.push(line); };
    return { code: runAttachCommand(mode, args, { home, env: {}, out: print, err: print }), text: lines.join('\n') };
  };

  it('is a dry run unless told to apply, and never shows a content', () => {
    const before = picture();
    for (const args of [[], ['--dry-run']]) {
      const { code, text } = run('attach', ...args);
      expect([code, text.includes('do-not-show'), text.includes('/opt/other')]).toEqual([0, false, false]);
      expect(text).toContain('Nothing was written.');
    }
    expect(picture()).toEqual(before);
  });

  it('applies to the named CLIs only, and says what the owner must do for codex', () => {
    expect(run('attach', '--cli', 'codex', '--apply').text).toMatch(/codex: changed[\s\S]*\+ SessionStart[\s\S]*backup[\s\S]*trust/);
    expect(read('claude')).toBe(SAMPLES.claude[1]);
    writeFileSync(fileOf('claude'), '{');
    expect(run('attach', '--apply').code).toBe(1);
    expect(read('muse')).toContain('memory hook');
  });

  it('is mounted beside the other memory commands', async () => {
    const lines: string[] = [];
    const print = (line: string): void => { lines.push(line); };
    const run = (...argv: string[]): Promise<number> => runMemoryCommand(argv, { stateDir: join(home, 'state'), out: print, err: print }, { ...MEMORY_COMMANDS, ...createAttachCommands({ home, env: {} }) });
    expect([await run('attach', '--cli', 'codex', '--apply'), await run('detach', '--cli', 'codex', '--apply'), await run('attach', '--other')]).toEqual([0, 0, 2]);
    expect(read('codex')).toBe(SAMPLES.codex[1]);
  });

  it.each([[['--apply', '--dry-run']], [['--cli']], [['--cli', 'other']], [['--force']]])('refuses wrong arguments: %s', (args) => {
    expect(run('attach', ...args).code).toBe(2);
  });
});
