// What the owner said must not be lost in silence: a note that cannot be read, a slow disk, a text withheld.
import { chmodSync, existsSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOTHING, putPrivate, RECORDED, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

const notes = (): string => join(station.stateDir, 'hook-sessions');
const note = (): string => join(notes(), readdirSync(notes())[0]!);
/** One event of each family of CLI, in the folder where the session is now. */
const EVENTS: Record<string, (moment: 'start' | 'owner', text: string, cwd: string) => object> = {
  claude: (moment, prompt, cwd) => ({ session_id: 's', cwd, prompt, source: 'startup', hook_event_name: moment === 'start' ? 'SessionStart' : 'UserPromptSubmit' }),
  codex: (...given) => EVENTS.claude!(...given),
  muse: (...given) => EVENTS.claude!(...given),
  vibe: (moment, prompt, cwd) => ({ session_id: 's', cwd, prompt, parent_session_id: null, input_kind: 'user', hook_event_name: moment === 'start' ? 'session_start' : 'pre_agent' }),
  agy: (moment, lastUserInput, cwd) => ({ conversationId: 's', cwd, lastUserInput, invocationNum: 0, hookEventName: moment === 'start' ? 'SessionStart' : 'PreInvocation' }),
  opencode: (moment, text, cwd) => ({ sessionId: 's', startFolder: cwd, moment: moment === 'start' ? 'start' : 'owner-text', text }),
};
const CLIS = Object.keys(EVENTS);
const run = (cli: string, moment: 'start' | 'owner', text = 'Go.', cwd = station.enrolled): Promise<string> => station.run(cli, EVENTS[cli]!(moment, text, cwd), { CLAUDE_PROJECT_DIR: cwd });
const texts = (): unknown[] => station.sent.filter(({ message }) => message.moment === 'owner-text').map(({ message }) => message.text);

describe('a note of the session that cannot be read', () => {
  const FAULTS: Record<string, () => void> = {
    'open to others': () => chmodSync(note(), 0o644),
    damaged: () => writeFileSync(note(), '{"folder'),
    'a link': () => { const file = note(); rmSync(file); symlinkSync('/etc/hostname', file); },
    'in a folder open to others': () => chmodSync(notes(), 0o755),
  };
  it.each(CLIS.flatMap((cli) => Object.keys(FAULTS).map((fault) => [cli, fault] as const)))('does not cost %s a text: %s', async (cli, fault) => {
    await run(cli, 'start');
    FAULTS[fault]!();
    await run(cli, 'owner');
    await run(cli, 'owner', 'Next.');
    expect(texts()).toEqual(['Go.', 'Next.']);
    // The block came at most once more.
    expect(station.moments().filter((moment) => moment === 'start').length).toBeLessThanOrEqual(2);
    expect(await run(cli, 'start')).toContain(cli === 'agy' ? '{}' : 'Data recalled.');
  });

  it('is written again, private', async () => {
    await run('codex', 'start');
    FAULTS['open to others']!();
    await run('codex', 'owner');
    expect(statSync(note()).mode & 0o777).toBe(0o600);
  });

  it.each(['codex', 'muse', 'vibe', 'agy'])('does not open another folder to %s', async (cli) => {
    await run(cli, 'start');
    station.sent.length = 0;
    FAULTS.damaged!();
    expect(['', '{}']).toContain(await run(cli, 'owner', 'Go.', station.other));
    expect(station.sent).toEqual([]);
  });
});

describe('the order of the work', () => {
  it('writes its note only after the text has left', async () => {
    const seen: boolean[] = [];
    station.answer = async ({ moment }) => { if (moment === 'owner-text') seen.push(existsSync(notes())); return moment === 'start' ? withBlock('Data recalled.') : RECORDED; };
    await run('claude', 'owner');
    expect([seen, existsSync(note())]).toEqual([[false], true]);
  });

  it('forgets the old sessions at a start, never at a message', async () => {
    await run('claude', 'start');
    const old = join(notes(), `${'a'.repeat(64)}.json`);
    putPrivate(old, '{}');
    utimesSync(old, 0, 0);
    await run('claude', 'owner');
    expect(existsSync(old)).toBe(true);
    await run('claude', 'start');
    expect(existsSync(old)).toBe(false);
  });
});

describe('a text that is withheld', () => {
  const KEY = 'Look:\n-----BEGIN PRIVATE KEY-----\nMIIEsecret\n-----END PRIVATE KEY-----';

  it.each(CLIS)('is told to the owner of %s without its content, and the late recall still comes', async (cli) => {
    station.answer = async () => NOTHING;
    await run(cli, 'start');
    if (cli === 'agy') await run(cli, 'owner');
    station.answer = async () => withBlock('Data recalled.');
    station.sent.length = 0;
    const out = await run(cli, 'owner', KEY);
    expect(out).toContain('Not recorded in the memory: this text holds a private key.');
    expect(out).toContain('Data recalled.');
    expect(out + JSON.stringify(station.sent)).not.toMatch(/MIIE|BEGIN/);
    expect(station.moments()).toEqual(['start']);
  });

  it('is withheld also when the key comes after the part that is read', async () => {
    const out = await run('claude', 'owner', `${'word '.repeat(30_000)}\n-----BEGIN PRIVATE KEY-----`);
    expect(out).toContain('holds a private key');
    expect(station.moments()).not.toContain('owner-text');
  });

  it('is told for a final answer too', async () => {
    const out = await station.run('claude', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: KEY }, { CLAUDE_PROJECT_DIR: station.enrolled });
    expect(JSON.parse(out)).toEqual({ systemMessage: 'Not recorded in the memory: this text holds a private key.' });
  });

  it('is told when the list of names is too long to be used', async () => {
    await run('codex', 'start');
    station.sent.length = 0;
    putPrivate(join(station.stateDir, 'masked-names.txt'), 'Acme Corp\n'.repeat(1_000));
    expect(JSON.parse(await run('codex', 'owner'))).toEqual({ systemMessage: 'Memory off: memory-masked-names-unsafe' });
    expect(station.sent).toEqual([]);
  });
});
