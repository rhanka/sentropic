// sentropic-memory: plugin of OpenCode for the workstation memory.
// Installed by `cluster-mesh memory attach --cli opencode`; do not edit.
//
// OpenCode has no command hooks. This plugin only turns its events into the
// moments of the generic hook, and runs that hook. The hook decides whether the
// folder is enrolled, and masks the text; this file sends nothing by itself.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** More than the hook takes, so that its own line arrives. */
const LIMIT_MS = 2_500;
/** What the hook gives for the model when no block came. */
const NOT_EMPTY = 'The memory of earlier sessions could not be read now. Do not conclude that it is empty.';

/** Runs the hook with one event. It resolves to its reply, or to an empty one: OpenCode never fails because of it. */
const runHook = (event) => new Promise((done) => {
  const mesh = join(homedir(), '.local', 'share', 'sentropic', 'mesh');
  let text = '';
  const finish = () => {
    clearTimeout(timer);
    try { done(JSON.parse(text) ?? {}); } catch { done({}); }
  };
  const child = spawn(join(mesh, 'node'), [join(mesh, 'bin', 'cluster-mesh'), 'memory', 'hook', '--cli', 'opencode'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => { child.kill('SIGKILL'); finish(); }, LIMIT_MS);
  child.on('error', finish);
  child.on('close', finish);
  child.stdout.on('data', (data) => { text += data; });
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify(event));
});

/** OpenCode calls every exported function as a plugin: this must stay the only export. */
export const SentropicMemory = async ({ client }, { run = runHook } = {}) => {
  /** Per session: the start folder, null for a sub-agent, the block, and the last answer. */
  const sessions = new Map();
  const questions = new Map();

  const sessionOf = async (id) => {
    if (!sessions.has(id)) {
      const { data } = await client.session.get({ path: { id } }).catch(() => ({}));
      sessions.set(id, data && !data.parentID && typeof data.directory === 'string' ? { folder: data.directory, texts: new Map() } : null);
    }
    return sessions.get(id);
  };
  const tell = async (id, moment, text, opens) => {
    const session = await sessionOf(id);
    if (!session) return;
    const reply = await run({ moment, sessionId: id, startFolder: session.folder, ...(text === undefined ? {} : { text }), ...(opens ? { opens } : {}) });
    // A block that did not come at the start comes with a later message of the owner.
    // When none came after a compaction, the block of before stays: it is old, but better than none.
    if (reply.block && !(reply.block === NOT_EMPTY && session.block)) session.block = reply.block;
    if (reply.notice) await client.tui.showToast({ body: { message: reply.notice, variant: 'warning' } }).catch(() => undefined);
  };
  const quietly = (work) => async (...args) => { try { await work(...args); } catch { /* the memory never stops OpenCode */ } };

  const events = {
    'session.compacted': ({ sessionID }) => tell(sessionID, 'compacted'),
    'session.deleted': async ({ info }) => { if (sessions.get(info.id)) await tell(info.id, 'end'); sessions.delete(info.id); },
    'question.asked': ({ id, questions: asked }) => { questions.set(id, asked); },
    'question.rejected': ({ requestID }) => { questions.delete(requestID); },
    'question.replied': async ({ sessionID, requestID, answers }) => {
      const asked = questions.get(requestID) ?? [];
      questions.delete(requestID);
      const lines = answers.map((answer, at) => (answer.length > 0 ? `"${asked[at]?.question ?? 'Question'}" -> "${answer.join(', ')}"` : '')).filter(Boolean);
      if (lines.length > 0) await tell(sessionID, 'owner-answer', lines.join('\n'));
    },
    'message.updated': ({ info }) => {
      const session = sessions.get(info.sessionID);
      // A summary is written by the compaction, and a message that calls a tool is not the last one.
      if (session && info.role === 'assistant') session.last = info.finish && info.finish !== 'tool-calls' && !info.summary && !info.error ? info.id : undefined;
    },
    'session.idle': async ({ sessionID }) => {
      const session = sessions.get(sessionID);
      const text = session?.texts.get(session.last)?.join('\n');
      session?.texts.clear();
      if (text) await tell(sessionID, 'final-answer', text);
    },
  };

  return {
    event: quietly(({ event }) => events[event.type]?.(event.properties)),
    'chat.message': quietly(async ({ sessionID }, { parts }) => {
      const session = await sessionOf(sessionID);
      if (!session) return;
      // OpenCode marks what it adds by itself as synthetic: files, reminders, the turn after a compaction.
      const text = parts.filter((part) => part.type === 'text' && !part.synthetic && !part.ignored).map((part) => part.text).join('\n');
      const opens = !session.started;
      session.started = true;
      if (text.trim()) await tell(sessionID, 'owner-text', text, opens);
      else if (opens) await tell(sessionID, 'start');
    }),
    'experimental.text.complete': quietly(async ({ sessionID, messageID }, { text }) => {
      const session = sessions.get(sessionID);
      if (session) session.texts.set(messageID, [...(session.texts.get(messageID) ?? []), text]);
    }),
    'experimental.chat.system.transform': quietly(async ({ sessionID }, { system }) => {
      const block = sessions.get(sessionID)?.block;
      if (block) system.push(block);
    }),
  };
};
