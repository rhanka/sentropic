// One small program in the place of Codex, Muse, Vibe and Claude, for the trial of Remote. It never calls a model: it holds a made-up
// conversation open for writing exactly as the real tool does, shows what is typed, writes it as a turn and answers it.
// The readers of cluster-mesh prove a tool by its process, its files and its locks, never by a name alone: install-tools.sh
// lays out that process (a copy of node under the name of each program) and starts this file in it. No reader is changed.
//   typed, with Return    one turn: « OK <tool> » to « reply OK »; `long 60` answers 60 lines; `slow 20` works for 20 s first
//   /new, with Return     another conversation of the same tool in the same terminal
// From outside, for the tool named by <tool>, in the exchange folder:
//   question-<tool>       a question opens between the next text and its Return (kill -USR2 does the same); once the file is gone, it closes
//   new-<tool>            /new
//   clear-<tool>          the person erases at the workstation what waits in the line
//   events-<tool>.jsonl   each text, Return, question and turn, with its time: the walk of the phone reads it
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const { FAKE_TOOL: tool, FAKE_ROOT: root, FAKE_EXCHANGE: exchange, FAKE_ID: startId, FAKE_TURNS = '70' } = process.env;

if (tool === 'vibe-server') {
  // The private server of Vibe: it holds the lock of the conversation that flock took under this same number, and ends with its parent.
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(); }, 300);
} else await terminal();

async function terminal() {
  if (!['codex', 'muse', 'vibe', 'claude'].includes(tool) || !root || !exchange || !startId || !process.stdin.isTTY) throw new Error('start this program by install-tools.sh, in a terminal');
  process.umask(0o077);
  const cwd = process.cwd();
  const event = (what, fields = {}) => appendFileSync(join(exchange, `events-${tool}.jsonl`), `${JSON.stringify({ at: Date.now(), what, pid: process.pid, ...fields })}\n`);
  const store = { codex, muse, vibe, claude }[tool](startId);
  let line = '';
  let turn; // The turn that goes on: { id, timer } or { id, question }.
  let armed = false;
  let pasting = false;

  const show = (text = '') => process.stdout.write(`\r\x1b[K${text ? `${text.replaceAll('\n', '\r\n')}\r\n` : ''}${turn?.question ? '? ' : turn ? '* ' : '> '}${line.replaceAll('\n', '\r\n')}`);

  function finish(answer) {
    const { id } = turn;
    turn = undefined;
    store.answer(id, answer);
    store.end(id);
    event('answered', { id });
    show(answer);
  }
  function submit() {
    const text = line.trim();
    line = '';
    if (!text) { show(); return; }
    if (text === '/new' || (tool === 'claude' && text === '/clear')) { renew(); return; }
    const id = randomUUID();
    store.ask(id, text);
    event('sent', { id, text });
    const [, seconds] = /^slow (\d+)/u.exec(text) ?? [];
    const [, count] = /^long (\d+)/u.exec(text) ?? [];
    const answer = count ? Array.from({ length: Math.min(200, Number(count)) }, (_, index) => `line ${index + 1} of ${tool}`).join('\n') : /reply OK/u.test(text) ? `OK ${tool}` : `${tool} read: ${text}`;
    turn = { id, timer: setTimeout(() => finish(answer), seconds ? Math.min(120, Number(seconds)) * 1_000 : 400) };
    show(text);
  }
  function openQuestion() {
    armed = false;
    if (turn) return;
    turn = { id: randomUUID(), question: true };
    // As the real tools: a turn goes on without an end and without a new message of the person, so their readers say « busy ».
    store.wait(turn.id);
    event('question', { id: turn.id, waits: line });
    show('May I run the made-up command?  1. Yes  2. No');
  }
  function closeQuestion(how) {
    const { id } = turn;
    turn = undefined;
    store.end(id);
    event('question-closed', { id, how });
    show(`(question closed: ${how})`);
  }
  /** Escape during a turn of Claude, as the page sends it to stop an answer. */
  function stop() {
    clearTimeout(turn.timer);
    event('stopped', { id: turn.id });
    turn = undefined;
    store.stop();
    show('(stopped)');
  }
  /** Claude: what lies between the marks of a paste, or comes in one block, is text. Only a Return that comes alone sends it. */
  function keysOf(data) {
    return data.split(/(\x1b\[20[01]~)/u).map((piece) => {
      if (/^\x1b\[20[01]~$/u.test(piece)) { pasting = piece === '\x1b[200~'; return ''; }
      return pasting || piece.length > 1 ? piece.replace(/\r\n?/gu, '\n') : piece;
    }).join('');
  }
  function renew() {
    if (turn?.timer) clearTimeout(turn.timer);
    const id = randomUUID();
    event('new', { id });
    if (store.renew) { turn = undefined; store.renew(id); show('(new conversation)'); return; }
    // The lock of Codex and the command line of Muse name their conversation: the same process starts again with the other name.
    process.stdin.setRawMode(false);
    process.stdout.write('\r\n(new conversation)\r\n');
    const env = { ...process.env, FAKE_ID: id, FAKE_TURNS: '1' };
    const [program, ...given] = tool === 'codex' ? ['/usr/bin/flock', '--no-fork', lockOf(id), process.execPath, process.argv[1]] : [process.execPath, ...process.execArgv, 'resume', id];
    process.execve(program, [program, ...given], env);
  }

  process.stdin.setRawMode(true);
  if (tool === 'claude') process.stdout.write('\x1b[?2004h'); // The page then marks a text of several lines as one paste.
  process.stdin.setEncoding('utf8').on('data', (data) => {
    // The reports that a terminal sends by itself are no text.
    const text = (tool === 'claude' ? keysOf(data) : data).replace(/\x1b\[(?:[IO]|<\d+;\d+;\d+[Mm]|\?[\d;]*[a-z]|\d*(?:;\d+)*[A-DFHR~])/gu, '');
    if (!text) return;
    if (/[^\r\n\x1b\x7f\x03]/u.test(text)) event('text', { text: text.replace(/[\r\n]+$/u, '') });
    for (const letter of text) {
      if (letter === '\r' || (letter === '\n' && tool !== 'claude')) {
        event('return', { waits: line, during: turn?.question ? 'question' : turn ? 'work' : 'rest' });
        // This is what the guard must prevent: a Return that answers a question in the place of the person.
        if (turn?.question) closeQuestion('ANSWERED BY A RETURN');
        else if (!turn) submit();
      } else if (letter === '\x1b') { if (turn?.question) closeQuestion('escape'); else if (turn && store.stop) stop(); } else if (letter === '\x7f') line = line.slice(0, -1);
      else if (letter === '\x03') { event('ctrl-c'); line = ''; } else if (letter >= ' ' || (tool === 'claude' && /[\n\t]/u.test(letter))) line += letter;
    }
    if (armed && line) openQuestion();
    show();
  });
  process.on('SIGUSR2', () => { if (turn?.question) closeQuestion('signal'); else if (line) openQuestion(); else armed = true; });
  const [asks, renews, clears] = ['question', 'new', 'clear'].map((what) => join(exchange, `${what}-${tool}`));
  let asked = false;
  setInterval(() => {
    const now = existsSync(asks);
    if (now && !asked) { armed = true; event('armed'); if (line) { openQuestion(); show(); } }
    if (!now && asked) { armed = false; if (turn?.question) closeQuestion('file gone'); }
    asked = now;
    if (existsSync(clears)) { rmSync(clears); event('cleared', { held: line }); line = ''; show(); }
    if (existsSync(renews)) { rmSync(renews); renew(); }
  }, 50);
  const leave = () => { event('ends'); store.close?.(); if (tool === 'claude') process.stdout.write('\x1b[?2004l'); process.stdin.setRawMode(false); process.exit(); };
  for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, leave);

  for (let number = 1; number <= Number(FAKE_TURNS); number += 1) {
    const id = randomUUID();
    store.ask(id, `made-up question ${number}`);
    store.answer(id, `made-up answer ${number} of ${tool}`);
    store.end(id);
  }
  writeFileSync(join(root, `${tool}.pid`), `${process.pid}\n`);
  event('ready', { id: startId, cwd });
  show(`fake ${tool}, ${FAKE_TURNS} made-up turns, conversation ${startId}`);
  await new Promise(() => {}); // Muse is started by --import: what follows on its command line is never run.

  function dayOf(date) { return date.toISOString().slice(0, 10).split('-'); }
  function lockOf(id) { return join(root, 'codex-home', 'thread-writer-locks', `${id}.lock`); }
  function append(path) { const file = openSync(path, 'a', 0o600); return (record) => writeSync(file, `${JSON.stringify(record)}\n`); }

  /** Codex 0.177.1: one rollout open for appending. Its writer lock was taken by flock, before this program took its place under the same number. */
  function codex(id) {
    const now = new Date();
    const folder = join(root, 'codex-home', 'sessions', ...dayOf(now));
    mkdirSync(folder, { recursive: true });
    const write = append(join(folder, `rollout-${now.toISOString().slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`));
    const record = (type, payload) => write({ timestamp: new Date().toISOString(), type, payload });
    const message = (payload) => record('event_msg', payload);
    record('session_meta', { id, session_id: id, timestamp: now.toISOString(), cwd, originator: 'codex_cli_rs', cli_version: '0.177.1', source: 'cli', thread_source: 'user' });
    return {
      ask(turnId, text) { message({ type: 'task_started', turn_id: turnId }); message({ type: 'user_message', message: text }); },
      wait(turnId) { message({ type: 'task_started', turn_id: turnId }); },
      answer(_, text) { message({ type: 'agent_message', message: text }); },
      end(turnId) { message({ type: 'task_complete', turn_id: turnId }); },
    };
  }

  /** Muse 1.5.5: one log open for writing, by a process whose command line names the conversation. */
  function muse(id) {
    const folder = join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'muse', 'sessions', ...dayOf(new Date()), id);
    mkdirSync(folder, { recursive: true });
    const write = append(join(folder, 'session.jsonl'));
    const record = (payloadType, payload) => write({ schema_version: 1, payload_type: payloadType, stream: { id }, payload });
    const step = (runId, detail) => record('runtime.session', { kind: 'run', run_id: runId, event: detail });
    record('runtime.session.metadata', { record: { workspace_root: cwd } });
    return {
      ask(runId, text) {
        const intent = randomUUID();
        record('runtime.user_intent.accepted', { intent_id: intent, refill_blocks: [{ kind: 'text', text }] });
        record('runtime.user_intent.materialized', { intent_id: intent, outcome: { kind: 'top_level_turn_started', run_id: runId } });
        step(runId, { kind: 'started', prompt: text });
      },
      wait(runId) { step(runId, { kind: 'started', prompt: '' }); },
      answer(runId, text) { step(runId, { kind: 'assistant_message_committed', text }); },
      end(runId) { step(runId, { kind: 'terminal', terminal: 'completed' }); },
    };
  }

  /**
   * Claude Code 2.1.358: one record that the process writes about itself, by its number and its start, and one transcript, which it does
   * not keep open. /new keeps the process: its record names another conversation, whose file comes with its first message.
   */
  function claude(first) {
    const base = process.env.CLAUDE_CONFIG_DIR;
    if (!base?.startsWith(`${root}/`)) throw new Error('the folder of the fake Claude must lie in the one of install-tools.sh');
    const folder = join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); // As the reader: without the flag u, one sign for each unit.
    const own = join(base, 'sessions', `${process.pid}.json`);
    for (const one of [folder, join(base, 'sessions')]) mkdirSync(one, { recursive: true });
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const [procStart, startedAt, version] = [stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19], Date.now(), '2.1.358'];
    let [id, parent, prompt, call] = [first, null];
    function state(status, waitingFor) {
      const now = Date.now();
      writeFileSync(`${own}.new`, JSON.stringify({ pid: process.pid, sessionId: id, cwd, startedAt, procStart, version, kind: 'interactive', entrypoint: 'cli',
        name: 'fake-claude', nameSource: 'user', status, waitingFor, updatedAt: now, statusUpdatedAt: now }), { mode: 0o600 });
      renameSync(`${own}.new`, own);
    }
    function row(type, fields) {
      const uuid = randomUUID();
      appendFileSync(join(folder, `${id}.jsonl`), `${JSON.stringify({ parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: id, version, entrypoint: 'cli', type, ...fields, uuid, timestamp: new Date().toISOString() })}\n`, { mode: 0o600 });
      parent = uuid;
    }
    const says = (block, stopReason) => row('assistant', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'made-up', content: [block], stop_reason: stopReason } });
    const hears = (content) => row('user', { promptId: prompt, message: { role: 'user', content } });
    const turns = {
      ask(_, text) { prompt = randomUUID(); state('busy'); hears(text); },
      answer(_, text) { says({ type: 'text', text }, 'end_turn'); },
      end() {
        if (call) hears([{ type: 'tool_result', tool_use_id: call, content: 'made-up result', is_error: false }]);
        call = undefined;
        row('system', { subtype: 'turn_duration', durationMs: 1, isMeta: false });
        state('idle');
      },
      /** A permission is asked for: no new message of the person, a call without its result, and the record says « waiting ». */
      wait() {
        call = `toolu_${randomUUID()}`;
        says({ type: 'tool_use', id: call, name: 'Bash', input: { command: 'made-up-command' } }, 'tool_use');
        state('waiting', 'permission prompt');
      },
      stop() { hears([{ type: 'text', text: '[Request interrupted by user]' }]); state('idle'); },
      renew(next) {
        [id, parent, prompt, call] = [next, null];
        state('idle');
        // Without a message, Claude has no file and nothing can be shared: a made-up turn comes a second later, as the others have one.
        setTimeout(() => {
          if (id !== next || prompt) return;
          turns.ask(next, 'made-up question 1');
          turns.answer(next, 'made-up answer 1 of claude');
          turns.end();
        }, 1_000);
      },
      close() { rmSync(own, { force: true }); },
    };
    state('idle');
    return turns;
  }

  /** Vibe 3.2.7: a store whose journal is chained by its digests, and a private server that holds the lock of the conversation. */
  function vibe(first) {
    const base = join(root, 'vibe-store');
    const install = join(root, 'vibe');
    const digest = (text) => createHash('sha256').update(text).digest('hex');
    let [id, server, write, sequence, previous, latest] = [first];
    const entry = (turnId, fields) => ({ id: randomUUID(), turnId, sessionId: id, generationStatus: 'completed', type: 'message', ...fields });
    const state = (status) => ({
      format: 'harness.public-session-state/v1', session: { id, parentSessionId: null, rootSessionId: id, title: 'Made-up conversation', status: { type: status } },
      latestTurn: latest ?? {}, history: { entries: [] },
    });
    function delta(operations) {
      sequence += 1;
      const body = JSON.stringify({ recovery_journal_record_version: 1, sequence, type: 'projection_delta', payload: { delta: operations }, previous_record_sha256: previous });
      previous = digest(body);
      write(`${body.slice(0, -1)},"record_sha256":"${previous}"}\n`);
    }
    function begin() {
      [sequence, previous, latest] = [0, null, undefined];
      const folder = join(base, 'unified', id);
      const generation = '0000000000000001';
      for (const one of [join(folder, 'generations', generation), join(folder, 'journal'), join(base, 'active')]) mkdirSync(one, { recursive: true, mode: 0o700 });
      const publish = (path, value) => { const text = JSON.stringify(value); writeFileSync(`${path}.new`, `${text}\n`, { mode: 0o600 }); renameSync(`${path}.new`, path); return digest(text); };
      const projection = publish(join(folder, 'generations', generation, 'projection.json'), { projection_state_version: 1, session_id: id, snapshot_sequence: 0, snapshot: state('idle'), session_api: { turn_outcomes: {} } });
      const manifest = publish(join(folder, 'generations', generation, 'manifest.json'), {
        manifest_version: 1, session_id: id, generation, snapshot_sequence: 0,
        recovery_journal_segment: { path: `journal/${generation}.jsonl`, first_sequence: 1 }, projection_state: { path: 'projection.json', sha256: projection, chunks: null },
      });
      const file = openSync(join(folder, 'journal', `${generation}.jsonl`), 'a', 0o600);
      write = (text) => writeSync(file, text);
      delta([{ op: 'set_envelope', state: state('idle') }]);
      publish(join(folder, 'CURRENT'), { store_format: 'mistral.vibe.unified-session-store/v1', store_format_minor: 1, session_id: id, generation, snapshot_sequence: 0, manifest_sha256: manifest });
      // Its two ways are real pipes, that the launcher opened as 3 and 4: the reader asks for them, and those of node are sockets.
      server = spawn('/usr/bin/flock', ['--no-fork', join(base, 'active', `${id}.lock`), join(install, 'bin', 'python'), join(install, 'bin', 'vibe-app-server')],
        { stdio: [3, 4, 'ignore'], env: { ...process.env, FAKE_TOOL: 'vibe-server' } });
      server.on('error', ({ message }) => event('no-server', { message }));
    }
    begin();
    return {
      ask(turnId, text) {
        latest = { id: turnId, sessionId: id, status: 'in_progress' };
        delta([{ op: 'append_entry', entry: entry(turnId, { role: 'user', source: 'turn_start', content: [{ type: 'text', text }] }) }, { op: 'set_envelope', state: state('running') }]);
      },
      wait(turnId) {
        latest = { id: turnId, sessionId: id, status: 'in_progress' };
        delta([{ op: 'set_envelope', state: state('running') }]);
      },
      answer(turnId, text) { delta([{ op: 'append_entry', entry: entry(turnId, { role: 'assistant', outcome: { type: 'committed' }, content: [{ type: 'text', text }] }) }]); },
      end(turnId) {
        latest = { id: turnId, sessionId: id, status: 'completed', stopReason: 'stop' };
        delta([{ op: 'set_envelope', state: state('idle') }]);
      },
      renew(next) {
        // The former server gives its lock back first: two locks would be two conversations.
        server.once('exit', () => { id = next; begin(); });
        server.kill('SIGKILL');
      },
      close() { server.kill('SIGKILL'); },
    };
  }
}
