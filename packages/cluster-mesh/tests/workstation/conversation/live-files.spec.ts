import {
  chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveTextFiles } from '../../../src/workstation/conversation/live-files.js';
import { agreementWritten, answer, fakeClaude, fixtureGrant, fixtureSource, liveProof, sample, SESSION, temporaryFolder, turnEnd, user } from './fixtures.js';
import { Reader, start, until, wait } from './reader.js';
import { host, piece } from './plugin-host.js';
import type { FileHandle } from 'node:fs/promises';
import type { Dir, Dirent, Stats } from 'node:fs';

const fault = vi.hoisted(() => ({ remove: (_path: string) => {}, move: (_to: string) => {} }));
vi.mock('node:fs', async load => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs,
    unlinkSync(path: string) { fault.remove(path); fs.unlinkSync(path); },
    linkSync(from: string, to: string) { fault.move(to); fs.linkSync(from, to); },
    renameSync(from: string, to: string) { fault.move(to); fs.renameSync(from, to); },
  };
});

const leaseIO = vi.hoisted(() => ({
  open: async (_path: string, _handle: FileHandle) => {},
  stat: async (_path: string, _entry: Stats) => {},
  unlink: async (_path: string) => {},
  unlinked: async (_path: string) => {},
  scan: (_dir: Dir) => {},
  time: (): number | undefined => undefined,
}));
vi.mock('node:fs/promises', async load => {
  const fs = await load<typeof import('node:fs/promises')>();
  return { ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const [path, flags] = args;
      const handle = await fs.open(...args);
      if (typeof path !== 'string') return handle;
      const time = leaseIO.time();
      if (time !== undefined && typeof flags === 'number' && (flags & constants.O_EXCL) && path.endsWith('.want')) {
        await handle.utimes(new Date(time), new Date(time));
      }
      await leaseIO.open(path, handle);
      return handle;
    },
    async lstat(path: Parameters<typeof fs.lstat>[0], options?: Parameters<typeof fs.lstat>[1]) {
      if (options || typeof path !== 'string') return fs.lstat(path, options);
      const entry = await fs.lstat(path);
      await leaseIO.stat(path, entry);
      return entry;
    },
    async unlink(path: Parameters<typeof fs.unlink>[0]) {
      if (typeof path === 'string') await leaseIO.unlink(path);
      await fs.unlink(path);
      if (typeof path === 'string') await leaseIO.unlinked(path);
    },
    async opendir(...args: Parameters<typeof fs.opendir>) {
      const dir = await fs.opendir(...args);
      leaseIO.scan(dir);
      return dir;
    },
  };
});

function setup(notices = false) {
  const root = temporaryFolder();
  const dir = join(root, 'sentropic', 'live-text');
  const file = (ext: string) => join(dir, SESSION + '.' + ext);
  const files = new LiveTextFiles({ XDG_CONFIG_HOME: root });
  const reader = files.follow(fixtureSource, 'fixture', notices);
  const write = (raw: string | Buffer) => writeFileSync(file('live'), raw, { mode: 0o600 });
  return { root, dir, file, files, reader, write };
}

function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, async pause() { enter(); await released; } };
}

function sibling(root: string, sessionId = SESSION) {
  return new LiveTextFiles({ XDG_CONFIG_HOME: root }).follow({ ...fixtureSource, sessionId }, 'fixture');
}

describe('lease interleavings', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Model file creation on the same clock as the reader, including jumps.
    leaseIO.time = () => Date.now();
  });

  afterEach(() => {
    leaseIO.open = leaseIO.stat = leaseIO.unlink = leaseIO.unlinked = async () => {};
    leaseIO.scan = () => {};
    leaseIO.time = () => undefined;
    vi.useRealTimers();
  });

  it('1a rotates an expired agreement before admitting queued permission events', async () => {
    const { root, file, reader } = setup(true);
    const h = host(-1, false, root);
    const list = barrier();
    const originalList = h.engine.fs.list;
    h.engine.fs.list = async path => { await list.pause(); return originalList(path); };
    h.setClock(Date.now);
    let pinned: number | undefined;
    try {
      vi.setSystemTime(1_000);
      await reader.renew();
      for (const suffix of ['want', 'lease']) {
        if (existsSync(file(suffix))) utimesSync(file(suffix), new Date(1_000), new Date(1_000));
      }
      const previous = lstatSync(file('want'));
      pinned = openSync(file('want'), 'r');
      vi.setSystemTime(15_000);
      h.permission();
      h.state();
      await list.entered;
      vi.setSystemTime(15_001);
      await reader.renew();
      vi.setSystemTime(15_002);
      list.release();
      await h.advance(0);
      expect(existsSync(file('ask'))).toBe(false);
      expect(h.calls).not.toContain('tool_input');
      expect(Math.ceil(lstatSync(file('want')).mtimeMs)).toBe(15_001);
      expect(lstatSync(file('want')).ino).not.toBe(previous.ino);
    } finally { if (pinned !== undefined) closeSync(pinned); list.release(); await reader.close(); }
  });

  it('1b keeps an expired agreement inert while dropping notices during a sweep', async () => {
    const { root, file, files, reader } = setup();
    const notice = files.follow(fixtureSource, 'fixture', true);
    const sweeper = sibling(root, 'sweep-session');
    const h = host(-1, false, root);
    h.setClock(Date.now);
    const removal = barrier();
    const removed = barrier();
    let sweep: Promise<void> | undefined;
    leaseIO.open = async (path, handle) => {
      if (!path.endsWith('/' + SESSION + '.want') || (await handle.stat()).size) return;
      const truncate = handle.truncate.bind(handle);
      handle.truncate = async size => {
        await truncate(size);
        await handle.utimes(new Date(), new Date());
      };
    };
    try {
      const start = Date.now();
      await reader.renew();
      for (const suffix of ['want', 'lease']) {
        if (existsSync(file(suffix))) utimesSync(file(suffix), new Date(start), new Date(start));
      }
      vi.setSystemTime(start + 11_000);
      // Visit the lease first so a later directory entry cannot hide a revival.
      leaseIO.scan = dir => {
        const entries: Dirent[] = [];
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) entries.push(entry);
        const lease = entries.findIndex(entry => entry.name === SESSION + '.lease');
        if (lease !== -1) entries.unshift(entries.splice(lease, 1)[0]!);
        vi.spyOn(dir, 'read').mockImplementation(async () => entries.shift() ?? null);
      };
      leaseIO.unlink = path => path.endsWith('/' + SESSION + '.lease') ? removal.pause() : Promise.resolve();
      leaseIO.unlinked = path => path.endsWith('/' + SESSION + '.lease') ? removed.pause() : Promise.resolve();
      sweep = sweeper.renew();
      await Promise.race([removal.entered, sweep]);
      await notice.close();
      removal.release();
      await Promise.race([removed.entered, sweep]);
      vi.setSystemTime(start + 11_001);
      await h.run([piece('x')]);
      expect(existsSync(file('live'))).toBe(false);
    } finally { removal.release(); removed.release(); await sweep; await notice.close(); await reader.close(); await sweeper.close(); }
  });

  it('2 keeps consent inert until stamped with the real-time clock', async () => {
    const { root, file, reader } = setup(true);
    const h = host(-1, false, root);
    const during = host(-1, false, root);
    const list = barrier();
    const stamp = barrier();
    const originalList = h.engine.fs.list;
    h.engine.fs.list = async path => { await list.pause(); return originalList(path); };
    const t = Date.now();
    let renewal: Promise<void> | undefined;
    h.setClock(Date.now);
    during.setClock(Date.now);
    leaseIO.open = async (path, handle) => {
      if (!path.endsWith('.want') || (await handle.stat()).size) return;
      const write = handle.writeFile.bind(handle);
      const utimes = handle.utimes.bind(handle);
      handle.writeFile = async (...args) => {
        await write(...args);
        // Emulate a VFS write on the preceding coarse tick exactly.
        await utimes(new Date(t - 2), new Date(t - 2));
        await stamp.pause();
      };
    };
    try {
      vi.setSystemTime(t + 1);
      h.permission();
      h.state();
      await list.entered;
      vi.setSystemTime(t + 2);
      renewal = reader.renew();
      expect(await Promise.race([stamp.entered.then(() => true), renewal.then(() => false)])).toBe(true);
      during.permission();
      during.state();
      await during.advance(0);
      expect(during.calls).not.toContain('tool_input');
      expect(existsSync(file('ask'))).toBe(false);
      stamp.release();
      await renewal;
      vi.setSystemTime(t + 3);
      list.release();
      await h.advance(0);
      expect(existsSync(file('ask'))).toBe(false);
      expect(h.calls).not.toContain('tool_input');
      expect(Math.ceil(lstatSync(file('want')).mtimeMs)).toBe(t + 2);
    } finally { stamp.release(); list.release(); await renewal; await reader.close(); }
  });

  it('3 lets a takeover finish when the displaced lease is renewed', async () => {
    const { root, file, reader, write } = setup();
    const next = sibling(root);
    const renew = barrier();
    const observed = barrier();
    let oldRenewal: Promise<void> | undefined;
    let takeover: Promise<void> | undefined;
    let pauseRenewal = false;
    let openedSuccessor = false;
    leaseIO.open = async (path, handle) => {
      if (path.endsWith('.want') && pauseRenewal && !(await handle.stat()).size) openedSuccessor = true;
      if (!path.endsWith('.lease')) return;
      const utimes = handle.utimes.bind(handle);
      handle.utimes = async (...args) => {
        if (pauseRenewal && !openedSuccessor) await renew.pause();
        await utimes(...args);
      };
    };
    try {
      const start = Date.now();
      await reader.renew();
      for (const suffix of ['want', 'lease']) {
        if (existsSync(file(suffix))) utimesSync(file(suffix), new Date(start - 100), new Date(start - 100));
      }
      const oldWant = lstatSync(file('want'));
      const oldLease = lstatSync(file('lease'), { throwIfNoEntry: false });
      pauseRenewal = true;
      vi.setSystemTime(start + 1);
      oldRenewal = reader.renew();
      const pending = await Promise.race([renew.entered.then(() => true), oldRenewal.then(() => false)]);
      leaseIO.stat = async (path, entry) => {
        if (openedSuccessor && path.endsWith('.lease') && entry.ino === oldLease?.ino) await observed.pause();
      };
      takeover = next.renew();
      if (pending) {
        expect(await Promise.race([observed.entered.then(() => true), takeover.then(() => false)])).toBe(true);
        renew.release();
        await oldRenewal;
      }
      observed.release();
      await takeover;
      expect(lstatSync(file('want')).ino).not.toBe(oldWant.ino);
      expect(lstatSync(file('lease')).ino).not.toBe(oldLease?.ino);
      write(JSON.stringify(sample('successor ')));
      await reader.renew();
      expect(await reader.read()).toBeNull();
      expect(await next.read()).toEqual(sample('successor '));
    } finally { renew.release(); observed.release(); await oldRenewal; await takeover; await reader.close(); await next.close(); }
  });

  it.each(['displaced reader', 'sibling sweep'])('keeps the takeover when the %s removes the observed lease', async cleanup => {
    const { root, dir, file, reader, write } = setup();
    const next = sibling(root);
    const sweeper = sibling(root, 'sweep-session');
    const observed = barrier();
    let takeover: Promise<void> | undefined;
    try {
      const start = Date.now();
      await reader.renew();
      const oldLease = lstatSync(file('lease'));
      let openedSuccessor = false;
      leaseIO.open = async path => { if (path.endsWith('.want')) openedSuccessor = true; };
      leaseIO.stat = async (path, entry) => {
        if (!openedSuccessor || !path.endsWith('/' + SESSION + '.lease') || entry.ino !== oldLease.ino) return;
        leaseIO.stat = async () => {};
        await observed.pause();
      };
      if (cleanup === 'sibling sweep') vi.setSystemTime(start + 11_000);
      takeover = next.renew();
      expect(await Promise.race([observed.entered.then(() => true), takeover.then(() => false)])).toBe(true);
      const successorWant = lstatSync(file('want'));
      expect(successorWant.size).toBe(0);
      if (cleanup === 'displaced reader') await reader.renew();
      else await sweeper.renew();
      expect(existsSync(file('lease'))).toBe(false);
      observed.release();
      await takeover;
      expect(agreementWritten(file('want'))).toBe(true);
      expect(lstatSync(file('want')).ino).toBe(successorWant.ino);
      const successorLease = lstatSync(file('lease'));
      write(JSON.stringify(sample('successor ')));
      await reader.renew();
      expect(await reader.read()).toBeNull();
      expect(await next.read()).toEqual(sample('successor '));
      expect(lstatSync(file('lease')).ino).toBe(successorLease.ino);
    } finally { observed.release(); await takeover; await reader.close(); await next.close(); await sweeper.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([false, true])('drains a late non-final preview on withdrawal (successor: %s)', async withSuccessor => {
    const { root, dir, file, reader } = setup();
    const next = sibling(root);
    const h = host(-1, false, root);
    const nextHook = host(-1, false, root);
    const unlinking = barrier();
    const unlinked = barrier();
    let stopping: Promise<void> | undefined;
    h.setClock(Date.now);
    nextHook.setClock(Date.now);
    try {
      const start = Date.now();
      await reader.renew();
      leaseIO.unlink = path => path.endsWith('.want') ? unlinking.pause() : Promise.resolve();
      leaseIO.unlinked = path => path.endsWith('.want') ? unlinked.pause() : Promise.resolve();
      stopping = reader.close();
      expect(await Promise.race([unlinking.entered.then(() => true), stopping.then(() => false)])).toBe(true);
      vi.setSystemTime(start + 1);
      await h.run([piece('late private preview ')]);
      expect(h.read()).toEqual(sample('late private preview '));
      expect(h.timers).toHaveLength(1);
      unlinking.release();
      if (withSuccessor) {
        expect(await Promise.race([unlinked.entered.then(() => true), stopping.then(() => false)])).toBe(true);
        await next.renew();
        expect(agreementWritten(file('want'))).toBe(true);
        vi.setSystemTime(start + 2);
        await nextHook.run([piece('successor preview ')]);
        expect(nextHook.read()).toEqual(sample('successor preview '));
        writeFileSync(file('part'), 'successor staging', { mode: 0o600 });
      }
      unlinked.release();
      await stopping;
      if (withSuccessor) {
        expect(await next.read()).toEqual(sample('successor preview '));
        expect(readFileSync(file('part'), 'utf8')).toBe('successor staging');
      } else {
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      unlinking.release();
      unlinked.release();
      await stopping;
      await reader.close();
      await next.close();
      await h.end();
      await nextHook.end();
    }
  });

  it('keeps an expired lease inert if the clock advances during steady-state renewal', async () => {
    const { file, reader } = setup();
    const start = Date.now();
    let advanceClock = false;
    let stats = 0;
    let pinned: number | undefined;
    leaseIO.open = async (path, handle) => {
      if (!path.endsWith('.want') || (await handle.stat()).size) return;
      const stat = handle.stat.bind(handle);
      handle.stat = async (...args) => {
        if (advanceClock && ++stats === 2) vi.setSystemTime(start + 11_000);
        return stat(...args);
      };
    };
    try {
      await reader.renew();
      const want = lstatSync(file('want'));
      const lease = lstatSync(file('lease'));
      pinned = openSync(file('want'), 'r');
      vi.setSystemTime(start + 1);
      advanceClock = true;
      await reader.renew();
      expect(Date.now()).toBe(start + 11_000);
      expect(lstatSync(file('lease'), { throwIfNoEntry: false })?.mtimeMs).toBe(lease.mtimeMs);
      await reader.renew();
      expect(lstatSync(file('want')).ino).not.toBe(want.ino);
    } finally { if (pinned !== undefined) closeSync(pinned); await reader.close(); }
  });

  it('4 preserves the successor when an expired creator wakes', async () => {
    const { root, dir, file, reader, write } = setup();
    const next = sibling(root);
    const creator = barrier();
    let renewal: Promise<void> | undefined;
    leaseIO.open = async path => {
      if (!path.endsWith('.want')) return;
      leaseIO.open = async () => {};
      await creator.pause();
    };
    try {
      const start = Date.now();
      renewal = reader.renew();
      await creator.entered;
      expect(lstatSync(file('want')).size).toBe(0);
      utimesSync(file('want'), 1, 1);
      vi.setSystemTime(start + 11_000);
      await next.renew();
      const want = lstatSync(file('want'));
      const lease = lstatSync(file('lease'), { throwIfNoEntry: false });
      creator.release();
      await renewal;
      expect(lstatSync(file('want')).ino).toBe(want.ino);
      expect(lstatSync(file('lease'), { throwIfNoEntry: false })?.ino).toBe(lease?.ino);
      write(JSON.stringify(sample('successor ')));
      expect(await next.read()).toEqual(sample('successor '));
    } finally { creator.release(); await renewal; await reader.close(); await next.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['symlink', 'zero-byte', 'old-reader'])('5 removes its displaced lease with a %s replacement', async kind => {
    const { root, file, reader } = setup();
    const h = host(-1, false, root);
    const sweeper = sibling(root, 'sweep-session');
    h.setClock(Date.now);
    try {
      const start = Date.now();
      await reader.renew();
      renameSync(file('want'), file('retired'));
      if (kind === 'symlink') symlinkSync(file('retired'), file('want'));
      else writeFileSync(file('want'), kind === 'old-reader' ? fixtureGrant + '?' : '', { mode: 0o600 });
      await reader.renew();
      expect(existsSync(file('lease'))).toBe(false);
      if (kind === 'old-reader') {
        vi.setSystemTime(start + 10_001);
        const renewed = new Date(Date.now() - 1);
        utimesSync(file('want'), renewed, renewed);
        await h.run([piece('legacy ')]);
        expect(h.read()).toEqual(sample('legacy '));
        writeFileSync(file('ask'), '{}', { mode: 0o600 });
        for (const suffix of ['live', 'ask']) utimesSync(file(suffix), new Date(start), new Date(start));
        await sweeper.renew();
        expect(existsSync(join(h.dir, 'sweep-session.want'))).toBe(true);
        expect(existsSync(file('live'))).toBe(true);
        expect(existsSync(file('ask'))).toBe(true);
      }
    } finally { await h.end(); await reader.close(); await sweeper.close(); }
  });
});

describe('exclusive answer files', () => {
  const id = '67d7b090-76ea-411a-a0e4-b092c2717e6b';
  async function offer() {
    const { reader, file, dir } = setup(true);
    await reader.renew();
    writeFileSync(file('ask'), JSON.stringify({ v: 1, source: 'claude-code', session: SESSION,
      ...liveProof(), since: 1, at: 1, asks: [] }), { mode: 0o600 });
    const ask = await reader.readAsk();
    const receipt = reader.publish(ask!, id, 'choice');
    if (typeof receipt === 'string') throw new Error(receipt);
    return { reader, dir, receipt, path: (kind: string) => file(id + '.' + kind) };
  }

  it.each(['taken', 'back'])('recovers a failed part unlink before proving %s', async winner => {
    let failures = 0;
    fault.remove = path => { if (path.endsWith('.part') && failures++ < 2) throw new Error('busy'); };
    const { reader, receipt, path, dir } = await offer();
    try {
      expect(lstatSync(path('part')).ino).toBe(lstatSync(path('answer')).ino);
      expect(receipt.check(false)).toBeNull();
      if (winner === 'taken') renameSync(path('answer'), path('taken'));
      expect(receipt.check(true)).toBe(winner);
    } finally { fault.remove = () => {}; await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('never replaces a back file created at the instant of retraction', async () => {
    const { reader, receipt, path, dir } = await offer();
    fault.move = to => { if (to.endsWith('.back')) writeFileSync(to, 'other', { flag: 'wx', mode: 0o600 }); };
    try {
      expect(receipt.check(true)).toBe('unproved');
      expect(readFileSync(path('back'), 'utf8')).toBe('other');
      expect(existsSync(path('answer'))).toBe(false);
    } finally { fault.move = () => {}; unlinkSync(path('back')); await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['taking', 'taken'])('honours a concurrent hook rename to .%s during retraction', async state => {
    const { reader, receipt, path, dir } = await offer();
    fault.remove = name => { if (name.endsWith('.answer')) renameSync(name, path(state)); };
    try {
      if (state === 'taking') {
        expect(receipt.check(true)).toBeNull();
        renameSync(path('taking'), path('taken'));
      }
      expect(receipt.check(true)).toBe('taken');
    }
    finally { fault.remove = () => {}; await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['taking', 'taken'])('requires confirmation after a claim (%s)', async state => {
    const { reader, receipt, path, dir } = await offer();
    try {
      renameSync(path('answer'), path('taking'));
      expect(receipt.check(false)).toBeNull();
      if (state === 'taken') renameSync(path('taking'), path('taken'));
      expect(receipt.check(true, true)).toBe(state === 'taken' ? 'taken' : 'unproved');
    } finally { await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['busy', 'gone'])('requires proof of withdrawal when the answer unlink fails (%s)', async faultKind => {
    const { reader, receipt, path, dir } = await offer();
    fault.remove = name => {
      if (!name.endsWith('.answer')) return;
      fault.remove = () => {};
      if (faultKind === 'gone') unlinkSync(path('answer'));
      throw new Error(faultKind);
    };
    try { expect(receipt.check(true)).toBe(faultKind === 'busy' ? 'back' : 'unproved'); }
    finally { fault.remove = () => {}; await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('sweeps both expired names after an interrupted link, preserving fresh or unrelated links', async () => {
    const { dir, reader } = setup();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    function pair(session: string, from: string, to: string, expired = true) {
      const prefix = join(dir, session + '.' + id + '.');
      writeFileSync(prefix + from, 'choice', { mode: 0o600 });
      linkSync(prefix + from, prefix + to);
      if (expired) utimesSync(prefix + from, 1, 1);
    }
    pair('new-wait', 'part', 'answer', false);
    pair('other-id', 'answer', 'unrelated');
    const keep = readdirSync(dir);
    for (const from of ['part', 'back']) for (const to of ['answer', 'taking', 'taken']) {
      pair(from + '-' + to, from, to);
    }
    try {
      await reader.renew();
      await reader.renew();
    } finally { await reader.close(); }
    expect(readdirSync(dir)).toEqual(keep);
  });
});

describe('one private request per followed Claude session', () => {
  it.each(['replaced', 'linked', 'expired'])('refuses reads and answers with a %s lease', async fault => {
    const { file, reader, write } = setup(true);
    await reader.renew();
    write(JSON.stringify(sample('visible ')));
    writeFileSync(file('ask'), JSON.stringify({ v: 1, source: 'claude-code', session: SESSION,
      ...liveProof(), since: 1, at: 1, asks: [] }), { mode: 0o600 });
    try {
      const ask = await reader.readAsk();
      expect(ask).not.toBeNull();
      if (fault === 'expired') utimesSync(file('lease'), 1, 1);
      else {
        renameSync(file('lease'), file('retired'));
        if (fault === 'linked') symlinkSync(file('retired'), file('lease'));
        else writeFileSync(file('lease'), '', { mode: 0o600 });
      }
      expect(await reader.read()).toBeNull();
      expect(await reader.readAsk()).toBeNull();
      const id = '67d7b090-76ea-411a-a0e4-b092c2717e6b';
      expect(reader.publish(ask!, id, 'choice')).toBe('stale-request');
      expect(existsSync(file(id + '.answer'))).toBe(false);
    } finally { await reader.close(); }
  });

  it('leaves an interrupted agreement inert and reclaims it after expiry', async () => {
    const { root, dir, file, reader, write } = setup(true);
    const plugin = host(-1, false, root);
    // The creating reader crashed after the exclusive .want open.
    writeFileSync(file('want'), '', { mode: 0o600 });
    try {
      plugin.permission();
      plugin.state();
      await plugin.advance(0);
      expect(existsSync(file('ask'))).toBe(false);
      expect(plugin.calls).not.toContain('tool_input');
      await reader.renew();
      expect(readdirSync(dir)).toEqual([SESSION + '.want']);
      utimesSync(file('want'), 1, 1);
      await reader.renew();
      expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant + '?');
      expect(lstatSync(file('lease')).size).toBe(0);
      write(JSON.stringify(sample('visible ')));
      expect(await reader.read()).toEqual(sample('visible '));
    } finally { await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rolls back the agreement if exclusive lease creation fails', async () => {
    const { dir, file, reader } = setup();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    symlinkSync(file('target'), file('lease'));
    try {
      await reader.renew();
      expect(readdirSync(dir)).toEqual([SESSION + '.lease']);
      expect(lstatSync(file('lease')).isSymbolicLink()).toBe(true);
      expect(await reader.read()).toBeNull();
      unlinkSync(file('lease'));
      await reader.renew();
      expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant);
    } finally { await reader.close(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['', '?'])('replaces only expired pre-upgrade requests (%j)', async marker => {
    const { reader, dir, file } = setup();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file('want'), marker, { mode: 0o600 });
    try {
      await reader.renew();
      expect(readFileSync(file('want'), 'utf8')).toBe(marker);
      utimesSync(file('want'), 1, 1);
      await reader.renew();
      expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant);
    } finally { await reader.close(); }
  });

  it('requires independent producer, transcript and grant evidence on both content files', async () => {
    const { reader, write, file } = setup(true);
    await reader.renew();
    try {
      for (const bad of [{ pid: undefined }, { pid: 4243 }, { procStart: '776' }, { transcriptPath: undefined },
        { transcriptPath: '/other/' + SESSION + '.jsonl' }, { fileKey: '1:3:1700000000123456789' },
        { fileKey: '1:2:1700000000123456788' }, { grant: undefined }, { grant: 'a'.repeat(64) }]) {
        write(JSON.stringify(sample('foreign ', bad)));
        writeFileSync(file('ask'), JSON.stringify({ v: 1, source: 'claude-code', session: SESSION, ...liveProof(),
          since: 1, at: 1, asks: [], ...bad }), { mode: 0o600 });
        expect(await reader.read()).toBeNull();
        expect(await reader.readAsk()).toBeNull();
      }
    } finally { await reader.close(); }
  });

  it('reads a completed text and a bounded request only under the same private lease', async () => {
    const { dir, reader, write, file } = setup(true);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const ask = file('ask');
    const replace = (raw: string | Buffer) => writeFileSync(ask, raw, { mode: 0o600 });
    const value = { v: 1, source: 'claude-code', session: SESSION, ...liveProof(), since: 100, at: 105,
      asks: [{ prompt: 'prompt-1', agent: null, tool: 'Bash', input: { command: 'ls' } }] };
    const raw = JSON.stringify(value);
    replace(raw);
    try {
      await reader.renew();
      expect(existsSync(ask)).toBe(false);
      write(JSON.stringify(sample('done', { end: true })));
      expect(await reader.read()).toEqual(sample('done', { end: true }));
      write(JSON.stringify(sample('unsafe', { end: 'true' })));
      expect(await reader.read()).toBeNull();
      for (const invalid of ['{', raw + ' '.repeat(65_536), Buffer.from([0xff]), ...[
        { source: 'other' }, { session: 'other' }, { v: 2 }, { more: 1 }, { at: 99 }, { since: '100' }, { asks: {} },
      ].map(extra => JSON.stringify({ ...value, ...extra }))]) {
        replace(invalid);
        expect(await reader.readAsk()).toBeNull();
      }
      replace(raw);
      expect(await reader.readAsk()).toEqual(value);
      chmodSync(ask, 0o640);
      expect(await reader.readAsk()).toBeNull();
      chmodSync(ask, 0o600);
      linkSync(ask, file('copy'));
      expect(await reader.readAsk()).toBeNull();
      unlinkSync(ask);
      symlinkSync(file('copy'), ask);
      expect(await reader.readAsk()).toBeNull();
      unlinkSync(ask);
      replace(raw);
      utimesSync(file('lease'), 0, 0);
      expect(await reader.readAsk()).toBeNull();
    } finally { await reader.close(); }
    expect(existsSync(ask)).toBe(false);
    expect(existsSync(file('copy'))).toBe(true);
  });

  it('sweeps expired request content without removing a watched wait', async () => {
    const { dir, reader } = setup();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    for (const name of ['old-session.ask', 'new-session.ask', 'text-only.ask']) {
      writeFileSync(join(dir, name), '{}', { mode: 0o600 });
      utimesSync(join(dir, name), 0, 0);
    }
    writeFileSync(join(dir, 'new-session.want'), fixtureGrant + '?', { mode: 0o600 });
    utimesSync(join(dir, 'new-session.want'), 0, 0);
    writeFileSync(join(dir, 'new-session.lease'), '', { mode: 0o600 });
    writeFileSync(join(dir, 'text-only.want'), fixtureGrant, { mode: 0o600 });
    await reader.renew();
    await reader.close();
    expect(readdirSync(dir).sort()).toEqual(['new-session.ask', 'new-session.lease', 'new-session.want', 'text-only.want']);
  });

  it('enables notices only for their readers and drops the request when the last one leaves', async () => {
    const { reader, file, files, write } = setup();
    await reader.renew();
    expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant);
    const one = files.follow(fixtureSource, 'fixture', true);
    const two = files.follow(fixtureSource, 'fixture', true);
    try {
      await one.renew();
      write(JSON.stringify(sample('live ')));
      await one.close();
      expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant + '?');
      const value = { v: 1, source: 'claude-code', session: SESSION, ...liveProof(), since: 100, at: 105, asks: [] };
      writeFileSync(file('ask'), JSON.stringify(value), { mode: 0o600 });
      expect(await two.readAsk()).toEqual(value);
      expect(await reader.readAsk()).toBeNull();
      await two.close();
      expect(readFileSync(file('want'), 'utf8')).toBe(fixtureGrant);
      expect(existsSync(file('ask'))).toBe(false);
      expect(await reader.read()).toEqual(sample('live '));
    } finally { await one.close(); await two.close(); await reader.close(); }
  });

  it('asks only after consent, forgets provisional words on detach, then reopens from the file', async () => {
    const fake = fakeClaude([user('u', 'hello', { promptId: 'prompt-1' })]);
    const dir = join(fake.env.HOME, '.config', 'sentropic', 'live-text');
    const module = start(fake);
    const denied = new Reader(module, fake);
    denied.allowed = false;
    denied.grant();
    await wait(20);
    expect(existsSync(dir)).toBe(false);
    const first = new Reader(module, fake, 3);
    first.grant();
    await until(() => agreementWritten(join(dir, SESSION + '.want')));
    writeFileSync(join(dir, SESSION + '.live'), JSON.stringify(sample('discarded ', {}, fake)), { mode: 0o600 });
    await until(() => first.text === 'discarded ');
    module.detach(3);
    await until(() => readdirSync(dir).length === 0);
    fake.append(answer('a', 'real text'), turnEnd('end'));
    const second = new Reader(module, fake, 4);
    second.producer = first.events[0]!.producer;
    second.after = 2;
    second.grant();
    await until(() => second.kinds.at(-1) === 'done');
    expect(second.events[0]!.producer).not.toBe(second.producer);
    expect(second.text).toBe('real text');
    second.allowed = false;
    await until(() => readdirSync(dir).length === 0);
  });

  it('renews only the private lease while watched and removes the files with the last reader', async () => {
    const { dir, file, files, reader, write } = setup();
    expect(existsSync(dir)).toBe(false);
    await reader.renew();
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(file('want')).mode & 0o777).toBe(0o600);
    const agreement = lstatSync(file('want'));
    expect(lstatSync(file('lease'))).toMatchObject({ size: 0 });
    expect(lstatSync(file('lease')).mode & 0o777).toBe(0o600);
    const recentlyRenewed = new Date(Date.now() - 5_000);
    utimesSync(file('lease'), recentlyRenewed, recentlyRenewed);
    const second = files.follow(fixtureSource, 'fixture');
    await second.renew();
    expect(lstatSync(file('lease')).mtimeMs).toBeGreaterThan(Date.now() - 10_000);
    expect(lstatSync(file('want'))).toMatchObject({ mtimeMs: agreement.mtimeMs, ctimeMs: agreement.ctimeMs });
    write(JSON.stringify(sample('safe ')));
    writeFileSync(file('part'), '', { mode: 0o600 });
    await reader.close();
    expect(await second.read()).toEqual(sample('safe '));
    await second.close();
    await second.renew();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['close', 'expiry'])('lets the newest program serve until %s, then restores the older reader', async why => {
    const { root, file, reader, write } = setup();
    const newer = new LiveTextFiles({ XDG_CONFIG_HOME: root }).follow(fixtureSource, 'fixture');
    try {
      await reader.renew();
      await newer.renew();
      write(JSON.stringify(sample('new ')));
      await reader.renew();
      expect(await reader.read()).toBeNull();
      expect(await newer.read()).toEqual(sample('new '));
      if (why === 'close') await newer.close();
      else utimesSync(file('lease'), 1, 1);
      await reader.renew();
      expect(await reader.read()).toBeNull();
      write(JSON.stringify(sample('resumed ')));
      await newer.close();
      expect(await reader.read()).toEqual(sample('resumed '));
    } finally { await reader.close(); await newer.close(); }
  });

  it.each(['removal', 'replacement', 'displacement on renewal', 'late rename'])('removes an orphaned ask after %s', async why => {
    const { file, reader } = setup(true);
    await reader.renew();
    writeFileSync(file('ask'), 'PRIVATE', { mode: 0o600 });
    unlinkSync(file('want'));
    if (why !== 'removal') writeFileSync(file('want'), '', { mode: 0o600 });
    const replacement = why === 'removal' ? null : lstatSync(file('want')).ino;
    if (why === 'displacement on renewal' || why === 'late rename') {
      await reader.renew();
      expect(existsSync(file('ask'))).toBe(false);
      if (why === 'late rename') writeFileSync(file('ask'), 'late', { mode: 0o600 });
    }
    await reader.close();
    expect(existsSync(file('ask'))).toBe(false);
    if (replacement) expect(lstatSync(file('want')).ino).toBe(replacement);
    else expect(existsSync(file('want'))).toBe(false);
  });

  it('leaves the serving program’s files intact when the displaced reader exits', async () => {
    const { root, file, reader, write } = setup(true);
    const newer = new LiveTextFiles({ XDG_CONFIG_HOME: root }).follow(fixtureSource, 'fixture', true);
    await reader.renew();
    await newer.renew();
    write(JSON.stringify(sample('still mine ')));
    writeFileSync(file('part'), 'pending', { mode: 0o600 });
    writeFileSync(file('ask'), 'successor', { mode: 0o600 });
    await reader.close();
    expect(await newer.read()).toEqual(sample('still mine '));
    expect(existsSync(file('part'))).toBe(true);
    expect(existsSync(file('ask'))).toBe(true);
    await newer.close();
  });

  it('reclaims expired sessions in bounded batches, sparing active, unrelated and linked entries', async () => {
    const { dir, reader } = setup();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const old = (name: string, data = '') => {
      const path = join(dir, name);
      writeFileSync(path, data, { mode: 0o600 });
      utimesSync(path, 1, 1);
      return path;
    };
    const other = join(temporaryFolder(), 'elsewhere.live');
    writeFileSync(other, 'untouched', { mode: 0o600 });
    utimesSync(other, 1, 1);
    symlinkSync(other, join(dir, 'linked-id.live'));
    linkSync(other, join(dir, 'hardlink.part'));
    old('too.live');
    old('unrelated.live.bak');
    old('unrelated.not-an-id.part');
    old('unrelated.want', 'other data');
    old('elsewhere.txt');
    chmodSync(old('insecure.live'), 0o644);
    old('in-use-id.live', JSON.stringify(sample('keep ', { session: 'in-use-id' })));
    writeFileSync(join(dir, 'in-use-id.want'), fixtureGrant, { mode: 0o600 });
    const keep = readdirSync(dir);
    old('ended-id-0.67d7b090-76ea-411a-a0e4-b092c2717e6b.part', 'interrupted');
    for (let i = 0; i < 12; i++) {
      const session = 'ended-id-' + i;
      if (i) old(session + '.want', fixtureGrant);
      old(session + '.lease');
      old(session + '.live', JSON.stringify(sample('old ', { session })));
      old(session + '.part', 'partial');
    }
    const remaining = () => readdirSync(dir).filter(name => name.startsWith('ended-id-')).length;
    await reader.renew();
    expect(remaining()).toBeLessThan(48);
    expect(remaining()).toBeGreaterThan(0);
    for (let i = 0; i < 5 && remaining(); i++) await reader.renew();
    await reader.close();
    expect(readdirSync(dir)).toEqual(keep);
    expect(lstatSync(other).nlink).toBe(2);
  });

  it.each(['live', 'part', 'ask'])('sweeps an oversized expired .%s by metadata only', async suffix => {
    const { dir, reader } = setup();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const path = (session: string) => join(dir, session + '.' + suffix);
    for (const session of ['old-session', 'new-session', 'active-id']) {
      writeFileSync(path(session), Buffer.alloc(70_000), { mode: 0o600 });
      if (session !== 'new-session') utimesSync(path(session), 1, 1);
    }
    writeFileSync(join(dir, 'active-id.want'), fixtureGrant + (suffix === 'ask' ? '?' : ''), { mode: 0o600 });
    try { await reader.renew(); } finally { await reader.close(); }
    expect(existsSync(path('old-session'))).toBe(false);
    expect(existsSync(path('new-session'))).toBe(true);
    expect(existsSync(path('active-id'))).toBe(true);
  });

  it.each(['non-private', 'non-empty', 'bad flag'])('sweeps stale text beside a %s request and leaves the request alone', async fault => {
    const { dir, reader } = setup();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const want = join(dir, 'other-session.want');
    const live = join(dir, 'other-session.live');
    writeFileSync(want, fault === 'bad flag' ? 'x' : fault === 'non-empty' ? 'invalid' : '', { mode: 0o600 });
    if (fault === 'non-private') chmodSync(want, 0o644);
    writeFileSync(live, 'expired', { mode: 0o600 });
    utimesSync(live, 1, 1);
    try { await reader.renew(); } finally { await reader.close(); }
    expect(readdirSync(dir)).toEqual(['other-session.want']);
  });

  it('accepts only a complete, bounded, well-formed v1 record for this session', async () => {
    const { reader, write } = setup();
    await reader.renew();
    const value = JSON.stringify(sample('full '));
    const cut = Buffer.from(value);
    cut[cut.indexOf('full')] = 0xff;
    for (const raw of ['', value.slice(0, -1), cut, 'null', JSON.stringify(sample('🌻'.repeat(16_384))),
      ...[{ v: 2 }, { source: 'other' }, { session: 'foreign' }, { prompt: '' }, { text: '' },
        { text: '\ud800' }, { agentId: 'child' }, { step: -1 }, { attempt: 0.5 }, { block: '1' },
      ].map(more => JSON.stringify(sample('PRIVATE ', more)))]) {
      write(raw);
      expect(await reader.read()).toBeNull();
    }
    write(value);
    expect(await reader.read()).toEqual(sample('full '));
    await reader.close();
  });

  it('does not read a link, an insecure file or a file belonging to someone else', async () => {
    const { reader, file, write } = setup();
    await reader.renew();
    write(JSON.stringify(sample('PRIVATE ')));
    chmodSync(file('live'), 0o644);
    expect(await reader.read()).toBeNull();
    chmodSync(file('live'), 0o600);
    const uid = process.getuid!();
    const owner = vi.spyOn(process, 'getuid').mockReturnValueOnce(uid).mockReturnValueOnce(uid).mockReturnValue(uid + 1);
    try { expect(await reader.read()).toBeNull(); } finally { owner.mockRestore(); }
    linkSync(file('live'), file('other'));
    expect(await reader.read()).toBeNull();
    unlinkSync(file('live'));
    symlinkSync(file('other'), file('live'));
    expect(await reader.read()).toBeNull();
    await reader.close();
    expect(existsSync(file('other'))).toBe(true);
  });

  it('does not renew or read through a replaced request', async () => {
    const { reader, file, write } = setup();
    await reader.renew();
    write(JSON.stringify(sample('PRIVATE ')));
    renameSync(file('want'), file('retired'));
    symlinkSync(file('retired'), file('want'));
    utimesSync(file('retired'), 1, 1);
    await reader.renew();
    expect(lstatSync(file('retired')).mtimeMs).toBe(1000);
    expect(await reader.read()).toBeNull();
    await reader.close();
  });

  it('does not renew through a symlinked lease', async () => {
    const { reader, file, write } = setup();
    await reader.renew();
    write(JSON.stringify(sample('PRIVATE ')));
    expect(await reader.read()).toEqual(sample('PRIVATE '));
    renameSync(file('lease'), file('retired'));
    symlinkSync(file('retired'), file('lease'));
    const stamp = new Date(Date.now() - 5_000);
    utimesSync(file('retired'), stamp, stamp);
    const retired = lstatSync(file('retired'));
    try {
      await reader.renew();
      expect(lstatSync(file('lease')).isSymbolicLink()).toBe(true);
      expect(lstatSync(file('retired')).mtimeMs).toBe(retired.mtimeMs);
      expect(await reader.read()).toBeNull();
    } finally { await reader.close(); }
  });

  it('refuses unsafe folders, linked ancestors and requests without touching their targets', async () => {
    for (const unsafe of ['mode', 'parent', 'want']) {
      const { root, dir, file, reader } = setup();
      const other = temporaryFolder();
      if (unsafe === 'parent') symlinkSync(other, join(root, 'sentropic'));
      else {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (unsafe === 'mode') chmodSync(dir, 0o755);
        else symlinkSync(join(other, 'file'), file('want'));
      }
      await reader.renew();
      await reader.close();
      expect(readdirSync(other)).toEqual([]);
      if (unsafe === 'want') expect(lstatSync(file('want')).isSymbolicLink()).toBe(true);
      else expect(existsSync(file('want'))).toBe(false);
    }
  });
});
