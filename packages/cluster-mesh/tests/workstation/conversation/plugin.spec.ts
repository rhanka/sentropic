import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fixtureGrant, sample, SESSION, temporaryFolder } from './fixtures.js';
import { checkRegistration, host, modulePath, piece, pluginPackage } from './plugin-host.js';

const chunks = [piece('one '), { kind: 'thinking', text: 'PRIVATE' }, piece('two '), { kind: 'stop' }];
const request = { index: 0, turnId: 't', model: 'test', effort: 'high', messageCount: 3 };

describe('Claude Code turn.step plugin', () => {
  it('obtains exact Linux lifetime and file evidence for the test process and a synthetic transcript', async () => {
    const h = host();
    const parent = temporaryFolder() + "/a 'copy";
    const transcript = parent + '/' + SESSION + '.jsonl';
    mkdirSync(parent);
    writeFileSync(transcript, '');
    const file = lstatSync(transcript, { bigint: true });
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    h.engine.process.hookEnv = async () => ({ CLAUDE_PID: String(process.pid) });
    let probe = '';
    h.engine.process.run = async ([command, ...args]) => {
      try {
        probe = execFileSync(command!, args, { encoding: 'utf8' });
        return { exitCode: 0, stdout: probe, stderr: '' };
      } catch (error) { probe = String(error); throw error; }
    };
    h.submit({ transcript_path: transcript });
    h.ask();
    await h.run([piece('live ')]);
    expect(existsSync(h.file('live')), probe).toBe(true);
    expect(h.read()).toMatchObject({ pid: process.pid, procStart, transcriptPath: transcript,
      fileKey: [file.dev, file.ino, file.birthtimeNs].join(':') });
  });

  it('defers the text and permission input until the admitted reader returns', async () => {
    const h = host();
    h.ask();
    const info = h.engine.session.info;
    h.engine.session.info = async () => { h.withdraw(); return info(); };
    await h.run([piece('live '), { kind: 'tool' }], undefined, 'end');
    h.ask();
    h.permission();
    await h.advance(0);
    h.withdraw();
    h.state();
    await h.advance(0);
    expect(h.calls).not.toContain('text');
    expect(h.calls).not.toContain('tool_input');
    h.ask(true);
    await h.advance(1000);
    expect(h.read().text).toBe('live ');
    expect(h.read('ask').asks[0].input.command).toBe('ls');
  });

  it.each([{ transcript_path: undefined }, { session_id: 'other-session' }, { prompt_id: 'other' },
    { agent_id: 'child' }])('passes the stream through without a matching classic hook %j', async fields => {
    const h = host();
    h.ask();
    h.submit(fields);
    expect(await h.run(chunks)).toEqual([0, 1, 2, 3]);
    await h.advance(200);
    expect(existsSync(h.file('live'))).toBe(false);
    expect(h.early).toEqual([]);
  });

  it('cannot retag a stalled prefix or retry under a renewed grant', async () => {
    const h = host();
    h.ask();
    h.afterWrite(() => {
      writeFileSync(h.file('want'), 'a'.repeat(64));
      utimesSync(h.file('want'), new Date(h.now()), new Date(h.now()));
    });
    await h.run([piece('former '), piece('grant ')]);
    await h.advance(200);
    expect(h.calls).toContain('write');
    expect(existsSync(h.file('live'))).toBe(false);
    await h.run([piece('fresh ')]);
    expect(h.read()).toEqual(sample('fresh ', { grant: 'a'.repeat(64) }));
  });

  it.each(['separate', 'legacy', 'expired', 'link', 'nonempty'])('checks preview freshness with a %s lease', async kind => {
    const h = host();
    h.ask();
    const start = h.now();
    await h.advance(10_001);
    const freshness = new Date(h.now() - 1);
    if (kind !== 'separate') utimesSync(h.file('want'), freshness, freshness);
    if (kind === 'legacy' || kind === 'link') unlinkSync(h.file('lease'));
    if (kind === 'link') {
      symlinkSync(h.file('want'), h.file('lease'));
    } else if (kind !== 'legacy') {
      writeFileSync(h.file('lease'), kind === 'nonempty' ? 'invalid' : '', { mode: 0o600 });
      const mtime = kind === 'expired' ? new Date(start - 1) : freshness;
      utimesSync(h.file('lease'), mtime, mtime);
    }
    await h.run([piece('fresh ')]);
    if (kind === 'separate' || kind === 'legacy') expect(h.read()).toEqual(sample('fresh '));
    else {
      expect(existsSync(h.file('live'))).toBe(false);
      expect(h.calls).not.toContain('text');
    }
  });

  it('registers literal events with inline hooks and passes $ only to top-level helpers', () => {
    checkRegistration(readFileSync(modulePath, 'utf8'));
    const check = (body: string) => () => checkRegistration(`export function register(on) { ${body} }`);
    expect(check('on(name, ($) => {})')).toThrow('string literal');
    expect(check("on('turn.step', handler)")).toThrow('inline function');
    expect(check("function local($) {} on('turn.step', ($) => local($))")).toThrow('top-level');
    expect(() => checkRegistration('export function register(listen) { listen(name, handler) }')).toThrow();
    expect(() => checkRegistration(`
      function read(h) { h.fs['read'](path) }
      export function register(on) { on('turn.step', ($) => read($)) }
    `)).toThrow();
  });

  it.each([
    "const listen = on; listen(name, handler)",
    "on['call'](null, name, handler)",
    "on.call(null, name, handler)",
    "on.bind(null)(name, handler)",
    "on('turn.step', ($) => { const { read } = $.fs; read(path) })",
    "on('turn.step', ($) => { const f = $.fs.read; f(path) })",
    "on('turn.step', ($) => $.fs['read'](path))",
    "on('turn.step', ($) => $.fs.read.call(null, path))",
    "on('turn.step', (host) => local(host))",
  ])('rejects indirect registration or host access in %s', body => {
    expect(() => checkRegistration('export function register(on) { ' + body + ' }')).toThrow();
  });

  it('publishes each growing prefix across renames through all forty lines and the final tool', async () => {
    const h = host();
    h.ask();
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`);
    const seen: string[] = [];
    h.afterRename(() => { seen.push(h.read().text); });
    h.beforePiece(async i => { if (i > 0 && i < lines.length && i % 2 === 0) await h.advance(200); });
    await h.run([...lines.map(line => piece(line)), { kind: 'tool', index: 1 }]);
    const pairs = Array.from({ length: 20 }, (_, i) => lines.slice(0, 2 * i + 2).join(''));
    expect(seen).toEqual([lines[0], ...pairs]);
    expect(h.read()).toEqual(sample(lines.join(''), { end: true }));
    expect(h.early).toEqual([]);
  });

  it('leaves a part changed in place by another writer alone', async () => {
    const h = host();
    h.ask();
    h.afterWrite(() => writeFileSync(h.file('part'), 'replacement'));
    await h.run([piece('original')]);
    expect(h.calls).not.toContain('rename');
    expect(readFileSync(h.file('part'), 'utf8')).toBe('replacement');
  });

  it('ships a single turn.step module in the package', () => {
    const json = (name: string) => JSON.parse(readFileSync(new URL(name, pluginPackage), 'utf8'));
    expect(json('package.json').files).toContain('assets/claude-live-text');
    expect(json('assets/claude-live-text/.claude-plugin/plugin.json').name).toBe('sentropic-live-text');
    expect(json('assets/claude-live-text/hooks/hooks.json')).toEqual({ modules: ['./register.js'] });
    expect(host().events).toEqual(['session.start', 'classic.Stop', 'classic.Interrupt', 'classic.StopFailure',
      'classic.UserPromptSubmit', 'classic.PostCompact', 'session.measure', 'session.end', 'turn.step', 'classic.PermissionRequest', 'session.state']);
  });

  it('finishes the sentence before a tool, even if the engine moves on immediately', async () => {
    const h = host();
    h.ask();
    expect(await h.run([piece('one '), piece('two'), { kind: 'tool', index: 1 }], undefined, 'end'))
      .toEqual([0, 1, 2]);
    await h.advance(0);
    expect(h.read()).toEqual(sample('one two', { end: true }));
    expect(h.early).toEqual([]);
    expect(h.timers).toHaveLength(0);
  });

  it('continues observing later text in the same response after publishing a complete block', async () => {
    const h = host();
    h.ask();
    await h.run([piece('one'), { kind: 'tool', index: 1 }, piece('two', 2), { kind: 'tool', index: 3 }]);
    expect(h.read()).toEqual(sample('two', { block: 2, end: true }));
    expect(h.timers).toHaveLength(0);
  });

  it('passes every original piece first and the same request once, even on each throw or rejection', async () => {
    const trial = async (failAt: number, reject = false, withdraw = false) => {
      const h = host(failAt, reject);
      h.ask();
      if (withdraw) h.afterWrite(h.detach);
      expect(await h.run(chunks)).toEqual([0, 1, 2, 3]);
      await h.advance(200);
      expect(h.early).toEqual([]);
      expect(h.requests).toEqual([request]);
      return h;
    };
    const baseline = await trial(-1);
    expect(baseline.read()).toEqual(sample('one two '));
    expect(baseline.calls).toEqual(expect.arrayContaining(['kind', 'text', 'timer', 'write', 'rename']));
    for (let i = 1; i <= baseline.calls.length; i++) {
      await trial(i);
      await trial(i, true);
    }
    const cleanup = (await trial(-1, false, true)).calls.indexOf('remove') + 1;
    expect(cleanup).toBeGreaterThan(0);
    await trial(cleanup, false, true);
    await trial(cleanup, true, true);
  });

  it('publishes the cumulative text at most every 200 ms, detecting retries and block changes', async () => {
    const h = host();
    h.ask();
    await h.run(chunks);
    expect(h.read()).toEqual(sample('one '));
    await h.advance(199);
    expect(h.read()).toEqual(sample('one '));
    await h.advance(1);
    expect(h.read()).toEqual(sample('one two '));
    expect(lstatSync(h.file('live')).mode & 0o777).toBe(0o600);
    expect(existsSync(h.file('part'))).toBe(false);
    for (const index of [0, 1]) {
      const retry = host();
      retry.ask();
      await retry.run([piece('first'), { kind: 'engine' }, piece('next', index)]);
      await retry.advance(200);
      expect(retry.read()).toEqual(sample('next', { attempt: index === 0 ? 1 : 0, block: index }));
    }
  });

  it.each(['crash', 'write', 'rename'])('publishes again after a %s leaves a part behind', async fault => {
    const h = host();
    h.ask();
    if (fault === 'crash') writeFileSync(h.file('part'), 'held', { mode: 0o600 });
    else if (fault === 'write') h.afterWrite(() => {
      h.afterWrite(() => {});
      throw new Error('short write');
    });
    else {
      h.faults.add('rename');
      h.faults.add('remove');
    }
    expect(await h.run(chunks)).toEqual([0, 1, 2, 3]);
    expect(existsSync(h.file('part'))).toBe(true);
    await h.advance(200);
    expect(existsSync(h.file('live'))).toBe(true);
    expect(h.read()).toEqual(sample('one two '));
    await h.run([piece('next step ')]);
    expect(h.read()).toEqual(sample('next step '));
    if (fault === 'crash') expect(readFileSync(h.file('part'), 'utf8')).toBe('held');
    await h.end();
  });

  it.each(['empty', 'existing', 'busy'])('retires a stalled writer after another publishes (%s)', async initial => {
    const root = temporaryFolder();
    const slow = host(-1, false, root);
    const fast = host(-1, false, root);
    slow.ask();
    await fast.advance(1); // Both hosts observe the write on the preceding tick.
    if (initial === 'busy') writeFileSync(slow.file('part'), 'held', { mode: 0o600 });
    if (initial === 'existing') {
      writeFileSync(slow.file('live'), JSON.stringify(sample('old text ')), { mode: 0o600 });
      utimesSync(slow.file('live'), 1, 1);
    }
    let release!: () => void;
    slow.afterWrite(() => new Promise<void>(resolve => {
      release = resolve;
      slow.afterWrite(() => {});
    }));
    await slow.run([piece('stale '), piece('suffix ')]);
    try {
      await fast.run([piece('new text '), piece('continues ')]);
      expect(fast.read()).toEqual(sample('new text '));
      // A replacement may have the same size and timestamp as its predecessor.
      if (initial === 'existing') utimesSync(fast.file('live'), 1, 1);
    } finally { release(); }
    await slow.advance(0);
    expect(fast.read()).toEqual(sample('new text '));
    await slow.advance(200);
    expect(slow.calls).not.toContain('rename');
    expect(slow.timers).toHaveLength(0);
    await fast.advance(200);
    expect(fast.read()).toEqual(sample('new text continues '));
    if (initial === 'busy') expect(readFileSync(slow.file('part'), 'utf8')).toBe('held');
    expect(readdirSync(slow.dir).filter(name => name.endsWith('.part'))).toHaveLength(initial === 'busy' ? 1 : 0);
  });

  it('does not rename a successor’s part when the request returns during a stalled write', async () => {
    const h = host();
    h.ask();
    h.afterWrite(() => {
      renameSync(h.file('part'), h.file('retired'));
      h.detach();
      h.ask();
      writeFileSync(h.file('part'), 'still being written', { mode: 0o600 });
    });
    await h.run([piece('old ')]);
    expect(h.calls).not.toContain('rename');
    expect(readFileSync(h.file('part'), 'utf8')).toBe('still being written');
    expect(existsSync(h.file('live'))).toBe(false);
  });

  it('continues publishing in the same step when scheduling throws', async () => {
    const h = host();
    h.ask();
    h.faults.add('timer');
    expect(await h.run(chunks)).toEqual([0, 1, 2, 3]);
    await h.advance(199);
    expect(h.read()).toEqual(sample('one '));
    await h.advance(1);
    expect(h.read()).toEqual(sample('one two '));
    await h.end();
    expect(h.timers).toHaveLength(0);
  });

  it.each(['end', 'break', 'throw', 'abort'] as const)('drops pending text and timers on %s', async exit => {
    const h = host();
    h.ask();
    if (exit === 'abort') {
      await h.run(chunks);
      expect(h.timers).toHaveLength(1);
      h.abort(); // The engine can still be waiting for another piece.
    } else if (exit === 'throw') await expect(h.run(chunks, undefined, exit)).rejects.toThrow('engine stopped');
    else await h.run(chunks, undefined, exit);
    expect(h.read()).toEqual(sample('one '));
    expect(h.timers).toHaveLength(0);
    await h.advance(200);
    expect(h.calls.filter(name => name === 'write')).toHaveLength(1);
    if (exit === 'abort') await h.end();
  });

  it('discards an in-flight write if the step ends before it returns', async () => {
    const h = host();
    h.ask();
    let release!: () => void;
    h.afterWrite(() => new Promise<void>(resolve => { release = resolve; }));
    expect(await h.run(chunks, undefined, 'end')).toEqual([0, 1, 2, 3]);
    release();
    await h.advance(0);
    expect(h.calls).not.toContain('rename');
    expect(readdirSync(h.dir)).toEqual([SESSION + '.lease', SESSION + '.want']);
    expect(h.timers).toHaveLength(0);
  });

  it('removes only its own publication when withdrawal races the rename', async () => {
    for (const replacement of [undefined, 'other writer ', 'two ']) {
      const h = host();
      h.ask();
      h.afterRename(() => {
        h.detach();
        if (replacement) {
          renameSync(h.file('live'), h.file('old'));
          writeFileSync(h.file('live'), JSON.stringify(sample(replacement)), { mode: 0o600 });
        }
      });
      await h.run(chunks);
      expect(h.calls).toContain('rename');
      if (replacement) expect(h.read()).toEqual(sample(replacement));
      else expect(readdirSync(h.dir)).toEqual([]);
      await h.end();
    }
  });

  it('ignores agents, ungranted steps and oversized UTF-8 envelopes', async () => {
    const h = host();
    await h.run(chunks);
    expect(h.calls).not.toContain('write');
    h.ask();
    await h.advance(200);
    expect(h.calls).not.toContain('probe');
    expect(h.calls).not.toContain('text');
    expect(existsSync(h.file('live'))).toBe(false);
    await h.run([piece('fresh ')]);
    expect(h.read()).toEqual(sample('fresh '));
    const child = host();
    child.ask();
    expect(await child.run(chunks, 'child')).toEqual([0, 1, 2, 3]);
    await child.run([piece('🌱'.repeat(16_384))]);
    expect(child.calls).not.toContain('write');
    expect(child.requests).toEqual([{ ...request, agentId: 'child' }, request]);
  });

  it.each([2_000, 5_000])('resumes the same step after %i ms away, including words written while away', async ms => {
    const h = host();
    h.ask();
    let restored;
    h.beforePiece(async i => {
      if (i === 1) {
        expect(h.read()).toEqual(sample('one '));
        h.withdraw();
      }
      if (i === 2) await h.advance(200);
      if (i === 3) {
        await h.advance(ms - 200);
        expect(h.calls.filter(name => name === 'write')).toHaveLength(1);
        expect(readdirSync(h.dir)).toEqual([]);
        h.ask();
        await h.advance(200);
        if (existsSync(h.file('live'))) restored = h.read();
      }
    });
    expect(await h.run(['one ', 'two ', 'three ', 'four '].map(word => piece(word)))).toEqual([0, 1, 2, 3]);
    expect(restored).toEqual(sample('one two three '));
    await h.advance(200);
    expect(h.read()).toEqual(sample('one two three four '));
    expect(h.early).toEqual([]);
    await h.end();
    expect(h.timers).toHaveLength(0);
  });

  it('restores a quiet step once after a lost request, then stops even while nobody is watching', async () => {
    const h = host();
    h.ask();
    await h.run([piece('already read ')]);
    await h.advance(200);
    h.withdraw();
    await h.advance(5000);
    h.ask();
    await h.advance(200);
    expect(existsSync(h.file('live'))).toBe(true);
    expect(h.read()).toEqual(sample('already read '));
    await h.advance(200);
    expect(h.calls.filter(name => name === 'write')).toHaveLength(2);
    h.withdraw();
    await h.advance(200);
    h.abort();
    h.ask();
    await h.advance(200);
    expect(h.timers).toHaveLength(0);
    expect(existsSync(h.file('live'))).toBe(false);
  });

  it('stops at withdrawal, between write and rename, and ten seconds after the last renewal', async () => {
    for (const why of ['detach', 'expired', 'race']) {
      const h = host();
      h.ask();
      if (why === 'race') h.afterWrite(h.detach);
      await h.run(chunks);
      if (why === 'detach') h.withdraw();
      await h.advance(10_001);
      expect(h.calls.filter(name => name === 'write')).toHaveLength(1);
      if (why === 'expired') expect(h.read()).toEqual(sample('one '));
      else expect(readdirSync(h.dir)).toEqual([]);
      if (why === 'race') expect(h.calls).not.toContain('rename');
    }
  });

  it('refuses a withdrawn request even if the answer is in flight', async () => {
    const h = host();
    h.ask();
    h.beforeList(h.withdraw);
    expect(await h.run(chunks)).toEqual([0, 1, 2, 3]);
    expect(h.calls).not.toContain('write');
  });

  it('never writes through a linked request, folder, live file or part', async () => {
    for (const ext of ['want', 'part', 'live', 'dir']) {
      const h = host();
      h.ask();
      const path = ext === 'dir' ? h.dir : h.file(ext);
      if (ext === 'want') {
        renameSync(path, h.file('other'));
        symlinkSync(h.file('other'), path);
      } else if (ext === 'dir') {
        renameSync(path, path + '.other');
        symlinkSync(path + '.other', path);
      } else symlinkSync(h.file('want'), path);
      await h.run(chunks);
      expect(h.calls).not.toContain('rename');
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(h.calls).not.toContain('write');
      expect(readFileSync(h.file('want'), 'utf8')).toBe(fixtureGrant);
    }
  });
});
