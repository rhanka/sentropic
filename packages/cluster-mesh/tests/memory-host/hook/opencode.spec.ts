import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkstation, NOT_EMPTY, NOTHING, withBlock, type Workstation } from './support.js';

type Handler = (input: object, output?: object) => Promise<void>;
type Plugin = (input: object, options: object) => Promise<Record<string, Handler>>;

let station: Workstation;
let plugin: Record<string, Handler>;
let toasts: string[];
const module = '../../../assets/memory-host/opencode-plugin.js';

beforeEach(async () => {
  station = createWorkstation();
  toasts = [];
  const { SentropicMemory } = await import(module) as { SentropicMemory: Plugin };
  const sessions: Record<string, object> = { o: { directory: station.enrolled }, child: { directory: station.enrolled, parentID: 'o' }, away: { directory: station.other } };
  const client = {
    session: { get: async ({ path }: { path: { id: string } }) => ({ data: sessions[path.id] }) },
    tui: { showToast: async ({ body }: { body: { message: string } }) => { toasts.push(body.message); } },
  };
  // The real hook answers, in this process: the plugin and the generic adapter are tested together.
  plugin = await SentropicMemory({ client }, { run: async (event: object) => JSON.parse(await station.run('opencode', event)) as object });
});
afterEach(() => station.remove());

const say = (sessionID: string, ...parts: object[]): Promise<void> => plugin['chat.message']!({ sessionID }, { parts: parts.map((part) => ({ type: 'text', ...part })) });
const emit = (type: string, properties: object): Promise<void> => plugin.event!({ event: { type, properties } });
const system = async (sessionID?: string): Promise<string[]> => {
  const out = { system: ['base'] };
  await plugin['experimental.chat.system.transform']!({ sessionID }, out);
  return out.system;
};
const answer = async (id: string, text: string, info: object): Promise<void> => {
  await plugin['experimental.text.complete']!({ sessionID: 'o', messageID: id, partID: 'p' }, { text });
  await emit('message.updated', { info: { id, sessionID: 'o', role: 'assistant', ...info } });
};
const sent = (): unknown[] => station.sent.map(({ message }) => [message.moment, message.text]);

describe('OpenCode plugin', () => {
  it('exports one plugin and nothing else, because OpenCode calls every export', async () => {
    expect(Object.keys(await import(module) as object)).toEqual(['SentropicMemory']);
  });

  it('gives the block to the model with each request, and renews it after a compaction', async () => {
    station.answer = async ({ moment }) => (moment === 'owner-text' ? NOTHING : withBlock(`Block at ${moment}.`));
    await say('o', { text: 'Go.' });
    await say('o', { text: 'Next.' });
    expect(await system('o')).toEqual(['base', 'Block at start.']);
    expect(await system()).toEqual(['base']);
    await emit('session.compacted', { sessionID: 'o' });
    expect(await system('o')).toEqual(['base', 'Block at compacted.']);
    expect(sent()).toEqual([['owner-text', 'Go.'], ['start', undefined], ['owner-text', 'Next.'], ['compacted', undefined]]);
  });

  it('keeps the old block when none comes after a compaction', async () => {
    await say('o', { text: 'Go.' });
    station.answer = async () => NOTHING;
    await emit('session.compacted', { sessionID: 'o' });
    expect(await system('o')).toEqual(['base', 'Data recalled.']);
    expect(toasts).toHaveLength(1);
  });

  it('replaces the first notice to the model by a real block, also when a text is withheld at the same time', async () => {
    station.answer = async () => NOTHING;
    await say('o', { text: 'Go.' });
    expect(await system('o')).toEqual(['base', NOT_EMPTY]);
    station.answer = async () => withBlock('Real block.');
    await say('o', { text: 'Look:\n-----BEGIN PRIVATE KEY-----' });
    expect(await system('o')).toEqual(['base', 'Real block.']);
    expect(toasts.at(-1)).toContain('holds a private key');
  });

  it('records what the owner typed, not what OpenCode added', async () => {
    await say('o', { text: 'Read this.' }, { text: 'content of a file', synthetic: true }, { text: 'x', ignored: true });
    await say('o', { text: 'Continue if you have next steps', synthetic: true });
    expect(sent()).toEqual([['owner-text', 'Read this.'], ['start', undefined]]);
  });

  it('records the answers of a question box', async () => {
    await emit('question.asked', { id: 'q', sessionID: 'o', questions: [{ question: 'Merge?' }, { question: 'Colour?' }] });
    await emit('question.replied', { sessionID: 'o', requestID: 'q', answers: [['Yes'], []] });
    await emit('question.replied', { sessionID: 'o', requestID: 'r', answers: [[]] });
    expect(sent()).toEqual([['owner-answer', '"Merge?" -> "Yes"']]);
  });

  it('records the final answer only', async () => {
    await say('o', { text: 'Go.' });
    await answer('m1', 'Looking.', { finish: 'tool-calls' });
    await answer('m2', 'Done.', { finish: 'stop' });
    await emit('session.idle', { sessionID: 'o' });
    await emit('session.idle', { sessionID: 'o' });
    await answer('m3', 'Summary.', { finish: 'stop', summary: true });
    await emit('session.idle', { sessionID: 'o' });
    expect(sent().slice(2)).toEqual([['final-answer', 'Done.']]);
  });

  it('ignores a sub-agent, an unknown session and a folder that is not enrolled', async () => {
    for (const id of ['child', 'unknown', 'away']) await say(id, { text: 'Go.' });
    expect(station.sent).toEqual([]);
  });

  it('shows one line when the memory is off, and never fails', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'off', reason: 'memory-mandate-expired' });
    await say('o', { text: 'Go.' });
    expect(toasts).toEqual(['Memory off: memory-mandate-expired']);
    expect(await system('o')).toEqual(['base', NOT_EMPTY]);
    station.answer = async () => withBlock('Data recalled.');
    await say('o', { text: 'Next.' });
    expect(await system('o')).toEqual(['base', 'Data recalled.']);
    await expect(plugin.event!({ event: { type: 'question.replied', properties: {} } })).resolves.toBeUndefined();
  });
});
