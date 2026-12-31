import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SESSION_FILE_MAX_BYTES, SESSION_FILE_MAX_COUNT, SESSION_FILE_TYPES } from '../../../src/trunk/session-files.js';
import { isSessionOptionsState } from '../../../src/trunk/session-options.js';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import type { ConversationChannel } from '../../../src/workstation/conversation/journal.js';
import { attachmentLine, sessionAttachmentTypes, visibleAttachmentText } from '../../../src/workstation/conversation/session-file-text.js';
import { AdapterProjection, permitsConversation } from '../../../src/workstation/conversation/wire-screen.js';
import { SESSION, user } from './fixtures.js';

const runtime = '/tmp/synthetic-station-files';
const root = join(runtime, 'sentropic-remote', 'files', '0123456789abcdef');
const photo = join(root, 'a'.repeat(22), 'photo.jpg');
const report = join(root, 'b'.repeat(22), 'report.pdf');
const offer = { types: SESSION_FILE_TYPES, maxFiles: SESSION_FILE_MAX_COUNT, maxBytes: SESSION_FILE_MAX_BYTES };

it('keeps the tool announcements independently editable', () => {
  const claude = sessionAttachmentTypes('claude');
  const codex = sessionAttachmentTypes('codex');
  if (claude && codex) expect(claude).not.toBe(codex);
});

it('formats both supported tools with and without text and puts Claude references after multiline paste', () => {
  const claude = '(attached: @' + photo + ' @' + report + ' )';
  const codex = '(attached: ' + photo + ' ' + report + ' )';
  expect(attachmentLine('hello?', [photo, report], 'claude')).toEqual({ line: 'hello? ' + claude });
  expect(attachmentLine(' ', [photo, report], 'claude')).toEqual({ line: claude });
  expect(attachmentLine('first\nsecond', [photo, report], 'claude')).toEqual({
    line: '\x1b[200~first\nsecond\x1b[201~ ' + claude,
  });
  expect(attachmentLine('hello?', [photo, report], 'codex')).toEqual({ line: 'hello? ' + codex });
  expect(attachmentLine(' ', [photo, report], 'codex')).toEqual({ line: codex });
  expect(attachmentLine('first\nsecond', [photo, report], 'codex')).toEqual({ line: 'first\nsecond ' + codex });
  for (const tool of ['vibe', 'muse', 'agy', 'gemini', 'opencode'] as const) {
    expect(sessionAttachmentTypes(tool)).toBeUndefined();
    expect(attachmentLine('hello?', [photo], tool)).toEqual({ reason: 'file-type' });
  }
});

it('projects both transcripts to the same attachment proof before screening', () => {
  vi.stubEnv('XDG_RUNTIME_DIR', runtime);
  onTestFinished(() => vi.unstubAllEnvs());
  const expected = 'please read (attached: photo.jpg report.pdf )';
  const source = user('attach-turn', 'please read (attached: @' + photo + ' @' + report + ' )');
  const claude = new ClaudeTurns(SESSION).read({ text: source, bytes: source.length, start: 0, oversized: false });
  expect(claude).toContainEqual(expect.objectContaining({
    data: expect.objectContaining({ status: 'user_message', metadata: expect.objectContaining({ text: expected }) }),
  }));
  const projection = new AdapterProjection(Date.now);
  const caps = { history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: true };
  const codex = projection.project([{
    key: 'message', turn: 'turn', kind: 'user', text: 'please read (attached: ' + photo + ' ' + report + ' )',
  }], caps, true);
  expect(codex).toContainEqual(expect.objectContaining({
    data: expect.objectContaining({ status: 'user_message', metadata: expect.objectContaining({ text: expected }) }),
  }));
  expect(visibleAttachmentText('other (attached: @/outside/photo.jpg )')).toBe('other (attached: @/outside/photo.jpg )');
  expect(visibleAttachmentText('\x1b[200~a\nb\x1b[201~ (attached: @' + photo + ' )')).toBe('a\nb (attached: photo.jpg )');
});

it('projects a sent file and a typed attachment suffix to identical replay records', () => {
  vi.stubEnv('XDG_RUNTIME_DIR', runtime);
  onTestFinished(() => vi.unstubAllEnvs());
  const sent = 'read this (attached: @' + photo + ' )';
  const typed = 'read this (attached: photo.jpg )';
  const replay = (text: string) => {
    const source = user('attach-turn', text);
    return new ClaudeTurns(SESSION).read({ text: source, bytes: source.length, start: 0, oversized: false });
  };
  expect(replay(sent)).toEqual(replay(typed));
  const caps = { history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: true };
  const project = (text: string) => new AdapterProjection(Date.now, Buffer.alloc(32)).project([
    { key: 'message', turn: 'turn', kind: 'user', text },
  ], caps, false);
  expect(project(sent.replace('@', ''))).toEqual(project(typed));
});

it('answers on an accepted watch and withdraws the offer when storage becomes unavailable', async () => {
  const module = createConversationModule({ env: {}, findSession: async () => null, intervalMs: 60_000 });
  onTestFinished(() => module.dispose());
  let available = true;
  const frames: Record<string, unknown>[] = [];
  const channel: ConversationChannel = {
    ch: 2, sid: 'native:demo', pid: 42, identity: 'agreement', cliHost: 'claude',
    allowed: () => true,
    handoff: async send => { send(() => true); },
    send: (record, current) => { if (!current()) return 0; frames.push(record); return 1; },
  };
  const files = { offer: () => available ? offer : undefined, receive: vi.fn() };
  const watch = { v: 1, t: 'x-sx-watch', ch: 2, s: 1, sid: channel.sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 } as const;
  const query = { v: 1, t: 'x-sx-options', ch: 2, s: 2, kind: 'query' } as const;
  const upload = { v: 1, t: 'x-sx-file', ch: 2, s: 3, kind: 'drop', upload: 'test' } as const;
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  module.watch(channel, query, true, files);
  module.watch(channel, upload, true, files);
  await tick();
  expect(frames).toHaveLength(0);
  expect(files.receive).not.toHaveBeenCalled();
  module.watch(channel, watch, true, files);
  module.watch(channel, query, true, files);
  await tick();
  expect(frames).toContainEqual({ t: 'x-sx-options', ch: 2, kind: 'state', revision: 1, files: offer });
  module.watch(channel, upload, false, files);
  expect(files.receive).toHaveBeenCalledWith(upload, true, false);
  available = false;
  module.watch(channel, { ...query, s: 4 }, true, files);
  await tick();
  const last = frames.at(-1)!;
  expect(last).toEqual({ t: 'x-sx-options', ch: 2, kind: 'state', revision: 2 });
  expect(permitsConversation(last)).toBe(true);
  expect(isSessionOptionsState({ ...last, v: 1, s: 1, settings: {} })).toBe(false);
  expect(permitsConversation({ t: 'x-sx-file', ch: 2, kind: 'kept', upload: 'one',
    file: 'a'.repeat(22), name: 'photo.jpg', path: photo })).toBe(false);
});
