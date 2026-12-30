import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as localTty from '../../../src/workstation/consent/tty-posix.js';
import { ANSWER_NOTICE, askConversationConsent, askShareListConsent, CONVERSATION_TERMS_TEXT, HISTORY_CONSENT, shareListStatement, WORKSTATION_NOTICE } from '../../../src/workstation/conversation/consent.js';
import { isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { disableRemoteControlServing } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { resolveExclusionsDir, setSessionExcluded } from '../../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { clearShareOptIn, readShareOptIn, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';

const sandboxes: RemoteAgentSandbox[] = [];
afterEach(() => { for (const sandbox of sandboxes.splice(0)) sandbox.dispose(); });

function setup() {
  const sandbox = createRemoteAgentSandbox();
  sandboxes.push(sandbox);
  const where = { configDir: sandbox.configDir, env: sandbox.env };
  const share = { sid: nativeCatalogueSid('demo'), hostGeneration: 'g1', incarnation: 'i1' };
  const opt = (liveChat = true, history = true) => {
    const result = setShareOptIn({ ...share, ...where, liveChat, ...(history ? { historyConsent: HISTORY_CONSENT } : {}) });
    if (!result.ok) throw new Error(result.message);
    return result.entry.shareRevision;
  };
  const allowed = (shareRevision: string, more = {}) => isConversationAllowed({ root: sandbox.root, ...share, ...where, shareRevision, ...more });
  return { sandbox, where, share, opt, allowed };
}

describe('conversation agreement', () => {
  it('says in plain words what it covers', () => {
    expect(CONVERSATION_TERMS_TEXT).toMatch(/already written in this session, and the next ones/);
    expect(CONVERSATION_TERMS_TEXT).toMatch(/passwords, keys and tokens/i);
    expect(CONVERSATION_TERMS_TEXT).toMatch(/on this workstation/i);
    expect(CONVERSATION_TERMS_TEXT).toMatch(/unrecognized secrets.*unchanged/i);
    expect(CONVERSATION_TERMS_TEXT).toContain('free sentences');
    expect(CONVERSATION_TERMS_TEXT).toContain('values continued on the next line');
    expect(CONVERSATION_TERMS_TEXT).toMatch(/site can also receive the raw text.*secrets/i);
    expect(CONVERSATION_TERMS_TEXT).not.toMatch(/terminal/i);
    expect(CONVERSATION_TERMS_TEXT).toMatch(/person in control.*questions.*own words.*once.*decline.*phone.*No permanent permission/);
    expect(HISTORY_CONSENT).not.toBe('unmasked-history-v1');
  });

  it('requires the new terms even for a matching saved v3 grant, preserving the terminal', async () => {
    const { share, where, opt, allowed } = setup();
    const revision = opt();
    const path = join(resolveExclusionsDir(where), 'share-allowlist.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const { sid, hostGeneration, incarnation, optedInAt } = saved.entries[0];
    writeFileSync(path, JSON.stringify({ version: 3, entries: [{ sid, hostGeneration, incarnation, optedInAt,
      shareRevision: revision, historyRevision: revision, liveChatRevision: revision }] }));
    expect(await allowed(revision)).toBe(false);
    expect(readShareOptIn({ ...where, sid: share.sid })?.shareRevision).toBe(revision);
    const legacy = setShareOptIn({ ...share, ...where, liveChat: true, historyConsent: 'unmasked-history-v1' as never });
    if (!legacy.ok) throw new Error('missing share');
    expect(await allowed(legacy.entry.shareRevision)).toBe(false);
    expect(await allowed(opt())).toBe(true);
  });

  it('requires fresh live-chat and history consent for this exact incarnation', async () => {
    const { opt, allowed } = setup();
    expect(await allowed(opt(false))).toBe(false);
    expect(await allowed(opt(true, false))).toBe(false);
    const revision = opt();
    expect(await allowed(revision)).toBe(true);
    expect(await allowed(revision, { incarnation: 'i2' })).toBe(false);
    expect(await allowed(revision, { hostGeneration: 'g2' })).toBe(false);
    const next = opt(true, false);
    expect([await allowed(revision), await allowed(next)]).toEqual([false, false]);
  });

  it.each(['unmasked-history-v1', 'masked-history-v2', 'future-history', null])('demotes only the entry with consent %j', async consent => {
    const { where, opt, allowed } = setup();
    const revision = opt();
    const path = join(resolveExclusionsDir(where), 'share-allowlist.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const sid = nativeCatalogueSid('other');
    saved.entries.push({ ...saved.entries[0], sid, historyConsent: consent });
    writeFileSync(path, JSON.stringify(saved));
    expect(await allowed(revision)).toBe(true);
    expect(await allowed(revision, { sid })).toBe(false);
    expect(readShareOptIn({ ...where, sid })).toMatchObject({ sid, shareRevision: revision });
    opt();
    expect(readShareOptIn({ ...where, sid })).not.toHaveProperty('historyRevision');
    saved.entries[1].historyRevision = 'different';
    writeFileSync(path, JSON.stringify(saved));
    expect(await allowed(revision)).toBe(false);
  });

  it('ends at withdrawal, exclusion by alias, or a damaged share store', async () => {
    const { opt, allowed, where, share, sandbox } = setup();
    const revision = opt();
    clearShareOptIn(share.sid, where);
    expect(await allowed(revision)).toBe(false);
    const next = opt();
    const alias = nativeCatalogueSid('other');
    setSessionExcluded(alias, { ...where, root: sandbox.root } as never);
    expect(await allowed(next, { aliases: [alias] })).toBe(false);
    expect(await allowed(next)).toBe(true);
    writeFileSync(join(resolveExclusionsDir(where), 'share-allowlist.json'), '{');
    expect(await allowed(next)).toBe(false);
  });

  it('refuses the serving latch and a durable stop', async () => {
    for (const stop of ['kill', 'serving']) {
      const { opt, allowed, sandbox } = setup();
      const revision = opt();
      expect(await allowed(revision)).toBe(true);
      if (stop === 'serving') disableRemoteControlServing(sandbox.root);
      else {
        mkdirSync(join(sandbox.root, 'remote-control'), { recursive: true });
        writeFileSync(join(sandbox.root, 'remote-control', 'kill'), '{}');
      }
      expect(await allowed(revision)).toBe(false);
    }
  });

  it('cannot dispatch across a writer and does not wait synchronously for it', async () => {
    const { opt, allowed, where } = setup();
    const revision = opt();
    mkdirSync(join(resolveExclusionsDir(where), '.exclusions.lock'));
    await expect(allowed(revision)).rejects.toThrow('share update in progress');
  });

  it('asks one question on the local terminal, with the whole text', async () => {
    let shown = '';
    const tty = (reply: () => string) => () => ({
      flushTypeAhead: () => undefined, write: (text: string) => { shown = text; }, readLine: async () => reply(),
    });
    expect(await askConversationConsent('demo', tty(() => /exactly: (\w+)/.exec(shown)![1]!))).toBe('accepted');
    expect(shown).toContain(CONVERSATION_TERMS_TEXT);
    expect(shown).not.toContain('VIEW AND CONTROL');
    expect(await askConversationConsent('demo', tty(() => ''), 'codex')).toBe('refused');
    expect(shown).toContain(`Share this codex conversation only.`);
    expect(shown).toContain(WORKSTATION_NOTICE);
    expect(shown).not.toContain(ANSWER_NOTICE);
    expect(await askConversationConsent('demo', tty(() => ''))).toBe('refused');
    expect(await askConversationConsent('demo', () => { throw new Error('no tty'); })).toBe('no-terminal');
  });

  it('asks on the controlling terminal even when the caller checked interactivity', async () => {
    const { sandbox, where, share, allowed } = setup();
    let shown = '';
    const open = vi.spyOn(localTty, 'openPosixControllingTty').mockImplementation(() => ({
      flushTypeAhead() {}, write(text) { shown += text; },
      readLine: async () => /exactly: (\w+)/.exec(shown)?.[1] ?? '',
    }));
    try {
      const options = { ...where, root: sandbox.root, session: share.sid, confirm: 'on', liveChat: true,
        readNativeInventory: async () => ({ complete: true, sessions: [{ id: 'demo', generation: 'g1',
          incarnation: 'i1', status: 'running' as const, socketPath: '/nowhere', cliHost: 'claude' as const }] }) };
      expect((await runRemoteControlVerbAsync('on', { ...options, isInteractive: false })).ok).toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect((await runRemoteControlVerbAsync('on', { ...options, isInteractive: true })).ok).toBe(true);
      expect(open).toHaveBeenCalledOnce();
      expect(shown).toContain(CONVERSATION_TERMS_TEXT);
      expect(await allowed(readShareOptIn({ ...where, sid: share.sid })!.shareRevision)).toBe(true);
    } finally { open.mockRestore(); }
  });

  it('is asked by `remote on` with live chat only, and a refusal changes nothing', async () => {
    const { sandbox, where, share, allowed } = setup();
    const inventory = async () => ({ complete: true, sessions: [{ id: 'demo', generation: 'g1', incarnation: 'i1',
      status: 'running' as const, socketPath: '/nowhere', cliHost: 'claude' as const }] });
    const ask = vi.fn(async () => 'refused' as 'refused' | 'accepted');
    const on = (liveChat: boolean) => runRemoteControlVerbAsync('on', { ...where, root: sandbox.root, session: share.sid,
      isInteractive: true, confirm: 'on', liveChat, askConversation: ask, readNativeInventory: inventory });
    expect((await on(false)).ok).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    const terminalOnly = readShareOptIn({ ...where, sid: share.sid })!.shareRevision;
    expect((await on(true)).ok).toBe(false);
    expect(readShareOptIn({ ...where, sid: share.sid })!.shareRevision).toBe(terminalOnly);
    ask.mockResolvedValue('accepted');
    const result = await on(true);
    expect(result).toMatchObject({ ok: true, warning: [
      expect.stringMatching(/already written and to come.*phone.*No permanent permission.*masked.*unrecognized secrets.*raw text/i),
    ] });
    expect(await allowed(readShareOptIn({ ...where, sid: share.sid })!.shareRevision)).toBe(true);
  });
});

it.each(['codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'] as const)(
  'a saved Claude grant leaves the terminal shared and gives %s no conversation consent', async tool => {
    const { sandbox, where, share, opt } = setup();
    const revision = opt();
    expect(await isConversationAllowed({ ...where, ...share, root: sandbox.root, shareRevision: revision, tool })).toBe(false);
    expect(readShareOptIn({ ...where, sid: share.sid })?.shareRevision).toBe(revision);
  }
);

describe('one question for a list of sessions', () => {
  const rows = [
    { kind: 'conversation' as const, tool: 'claude', label: 'stp-apps (sentropic)', detail: 'pid 41234, since 2026-12-26 08:12, n-01' },
    { kind: 'terminal' as const, tool: 'codex', label: 'review-b (h2a)', detail: 'pid 52110, since 2026-12-27 21:40, n-89',
      reason: 'other version' }];
  const prompt = { rows, alreadyShared: 4, leftOut: ['essai (stopped one by one)', 'compta (excluded)'] };
  const code = (shown: string) => /exactly: (\w+)/.exec(shown)![1]!;

  it('shows the exact text, with the terms of a single agreement', async () => {
    let shown = '';
    let limit = 0;
    const calls: string[] = [];
    const answer = await askShareListConsent(prompt, () => ({
      flushTypeAhead: () => { calls.push('flush'); }, write: text => { calls.push('write'); shown = text; },
      readLine: async timeout => { limit = timeout; return code(shown); }, close: () => { calls.push('close'); } }));
    expect(answer).toBe('accepted');
    expect(calls).toEqual(['flush', 'write', 'close']);
    expect(limit).toBe(300_000);
    expect(shown).toBe(`
[remote-control] Session: 2 sessions of this workstation
Share these 2 sessions with the site: 1 marked conversation, 1 marked no conversation.
They come from every folder. Sessions opened later are not shared.
For every session listed, the person in control can type in it, and the site can receive its raw text, secrets included.
For each session marked conversation, also:
${CONVERSATION_TERMS_TEXT}

  1. conversation  claude  stp-apps (sentropic)
     pid 41234, since 2026-12-26 08:12, n-01
  2. no conversation  codex  review-b (h2a): other version
     pid 52110, since 2026-12-27 21:40, n-89

Already shared, unchanged: 4
Left out: essai (stopped one by one), compta (excluded)
To leave one out: press Enter, run "h2a remote off <n-...>", then run this command again.
To stop them all later: h2a remote off --all
This question closes in 5 minutes.
  Source: human-rc-line
  Press Enter (or anything else) to DENY.
  To APPROVE, type the displayed code exactly: ${code(shown)}
> `);
  });

  it('omits what does not apply and stays two lines per session', () => {
    const text = shareListStatement({ rows: Array.from({ length: 74 }, () => rows[1]!), alreadyShared: 0, leftOut: [] });
    expect(text).toContain('Share these 74 sessions with the site: 74 marked no conversation.\n');
    expect(text).not.toMatch(/marked conversation|Already shared|Left out/);
    expect(text).not.toContain(CONVERSATION_TERMS_TEXT);
    expect(text).toContain('\n 74. no conversation  codex  review-b (h2a): other version\n');
    expect(text.split('\n')).toHaveLength(3 + 1 + 148 + 1 + 3);
    expect(shareListStatement({ rows: [rows[0]!], alreadyShared: 0, leftOut: [] })).toMatch(/^Share this session with the site: 1 marked conversation\./);
  });

  it('says where permission requests are handled, for the tools that are listed', () => {
    const text = (...tools: string[]) => shareListStatement({ alreadyShared: 0, leftOut: [], rows: tools.map(tool => ({ ...rows[0]!, tool })) });
    const says = (value: string) => [ANSWER_NOTICE, WORKSTATION_NOTICE].map(notice => value.includes(notice));
    expect(says(text('claude'))).toEqual([true, false]);
    expect(says(text('codex', 'muse'))).toEqual([false, true]);
    expect(says(text('vibe', 'claude'))).toEqual([true, true]);
    expect(says(shareListStatement({ alreadyShared: 0, leftOut: [], rows: [rows[1]!] }))).toEqual([false, false]);
    expect(text('claude', 'agy')).not.toMatch(/terminal/i);
  });

  it('accepts the new code only', async () => {
    const codes: string[] = [];
    const reply = (answer: (shown: string) => string | null) => {
      let shown = '';
      return askShareListConsent(prompt, () => ({ flushTypeAhead() {}, write(text) { shown = text; codes.push(code(text)); },
        readLine: async () => answer(shown) }));
    };
    for (const wrong of ['', 'y', 'yes', 'AAAAAAA']) expect(await reply(() => wrong)).toBe('refused');
    expect(await reply(() => null)).toBe('refused');
    expect(await reply(() => codes[0] === codes.at(-1) ? '' : codes[0]!)).toBe('refused');
    expect(await askShareListConsent(prompt, () => { throw new Error('no tty'); })).toBe('no-terminal');
  });
});
