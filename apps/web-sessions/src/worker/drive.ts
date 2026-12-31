import type { Delivery, SendRequest, SessionMesh, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { makeDriveRule, type RuleDraft } from '../../../../packages/llm-mesh/src/sessions/rules.js';
import { text } from '../panel/text.js';
import { enabledSites } from '../sites/grants.js';
import { sitePattern } from '../sites/addresses.js';
import type { createSessionStore } from '../store/db.js';
import { createDriveStore } from '../store/drive.js';
import { digestText } from '../store/id.js';
import { driveCandidate, safeDriveText } from './drive-message.js';

export function createDrive(sessions: ReturnType<typeof createSessionStore>, mesh: SessionMesh,
  send: (target: SessionRecord, request: SendRequest) => Promise<Delivery>,
  unchanged: (id: string, watchId: string) => Promise<boolean>) {
  const store = createDriveStore();
  const key = (...parts: string[]) => digestText(JSON.stringify(parts));
  let stopped = false;

  async function maySend(target: SessionRecord, request: SendRequest) {
    const { origin } = request;
    if (origin.by !== 'rule') return true;
    const destination = await sessions.get(target.id);
    if (!destination || destination.requiresOwnerSend) return false;
    const state = await store.read();
    const rule = state.rules.find(row => row.id === origin.ruleId && row.to === target.id && row.from === origin.from);
    if (!rule || !(Date.parse(rule.until) > Date.now()) || stopped || state.paused
      || !state.proposals.some(row => row.id === request.inputId && row.ruleId === rule.id
        && row.phase === 'sending' && row.hop === origin.hop
        && (target.accountKind !== 'work' || row.approved === true))) return false;
    const source = (await sessions.list()).find(row => row.id === rule.from);
    if (!source || [source.provider, target.provider].some(site => state.pausedSites.includes(site))) return false;
    const grants = await enabledSites();
    return [source.address, target.address].every(address => grants.includes(sitePattern(address) ?? ''));
  }

  async function deliver(id: string, approved: boolean) {
    const state = await store.read();
    const ruleId = state.proposals.find(row => row.id === id)?.ruleId;
    const route = state.rules.find(rule => rule.id === ruleId);
    if (!route) return;
    const records = await sessions.list();
    const from = records.find(record => record.id === route.from);
    const to = records.find(record => record.id === route.to);
    if (!from || !to || stopped) return;
    const item = await store.reserve(id, approved, [from.provider, to.provider], to.accountKind === 'work');
    if (!item) return;
    const request: SendRequest = { inputId: id, text: `${text.p1.rules.aiPrefix(safeDriveText(from.name))}\n\n${item.proposal.text}`,
      origin: { by: 'rule', ruleId: item.rule.id, from: from.id, hop: item.hop } };
    let delivery: Delivery;
    try {
      const available = await maySend(to, request) && !await sessions.unconfirmed(to.id);
      delivery = available ? await send(to, request) : { inputId: id, disposition: 'refused', reason: 'busy' };
    } catch { delivery = { inputId: id, disposition: 'uncertain' }; }
    if (delivery.disposition === 'applied') {
      const cursor = delivery.turnKey;
      await store.settle(id, 'sent', cursor ? await key(to.id, cursor) : undefined);
      if (cursor && !stopped) {
        void (async () => { for await (const _event of follow(to.id, cursor, new AbortController().signal)) { /* Drain. */ } })().catch(() => {});
      }
    } else if (delivery.disposition === 'refused') {
      await store.settle(id, delivery.reason === 'stopped' ? 'refused' : 'waiting');
      if (delivery.reason === 'site_changed') await pauseSite(to.id);
    } else await store.settle(id, 'uncertain');
  }

  async function pauseSite(id: string) {
    const site = (await sessions.list()).find(row => row.id === id)?.provider;
    if (!site) return;
    await store.change(state => {
      if (state.rules.length && !state.pausedSites.includes(site)) state.pausedSites.push(site);
    });
  }

  async function complete(id: string, cursor: string, turnKey: string, observed: string, watchId: string) {
    const state = await store.read();
    if (!state.rules.some(rule => rule.from === id && Date.parse(rule.until) > Date.now())) return;
    const page = (await sessions.get(id))?.page;
    const turn = page?.turns.at(-1);
    if (page?.cursor !== cursor || !turn || turn.key !== turnKey || turn.text !== observed) return;
    const candidate = driveCandidate(state, turn, id, await key(id, cursor), Date.now());
    if (!candidate?.text.trim()) return;
    const proposalId = await key(id, cursor, turnKey);
    if (!await unchanged(id, watchId)) return;
    if (await store.enqueue({ id: proposalId, ruleId: candidate.rule.id, text: candidate.text, phase: 'queued', observedAt: Date.now() })) {
      await deliver(proposalId, false);
    }
  }

  async function* follow(id: string, cursor: string, signal: AbortSignal) {
    let observed = '';
    let completion: { turnKey: string; watchId: string } | undefined;
    for await (const event of mesh.follow(id, cursor, signal)) {
      if (event.type === 'content_delta') observed += event.data.delta;
      if (event.type === 'content_replace') observed = event.data.text;
      if (event.type === 'done') {
        const { state, turnKey, watchId } = event.data.metadata ?? {};
        if (state === 'complete' && typeof turnKey === 'string' && typeof watchId === 'string') completion = { turnKey, watchId };
      }
      if (event.type === 'refused' && event.data.reason === 'site_changed') void pauseSite(id).catch(() => {});
      yield event;
    }
    if (completion) void complete(id, cursor, completion.turnKey, observed, completion.watchId).catch(() => {});
  }

  return {
    maySend, follow, snapshot: store.read,
    add: (draft: RuleDraft) => store.change(async state => {
      const records = await sessions.list();
      const to = records.find(row => row.id === draft.to);
      if (!to || !records.some(row => row.id === draft.from)) throw Error('rule');
      const rule = makeDriveRule(draft, to, crypto.randomUUID(), Date.now());
      state.rules.push(rule);
      return rule;
    }),
    async mode(id: string, mode: 'ask' | 'send') {
      const records = await sessions.list();
      return store.change(state => {
        const rule = state.rules.find(row => row.id === id);
        if (!rule || !['ask', 'send'].includes(mode)
          || (mode === 'send' && records.find(row => row.id === rule.to)?.accountKind !== 'personal')) throw Error('rule');
        rule.mode = mode;
      });
    },
    remove: (id: string) => store.change(state => {
      state.rules = state.rules.filter(rule => rule.id !== id);
      state.proposals = state.proposals.filter(proposal => proposal.ruleId !== id);
    }),
    removeSession: (id: string, remove: () => Promise<void>) => store.change(async state => {
      await remove();
      const dropped = new Set(state.rules.filter(rule => rule.from === id || rule.to === id).map(rule => rule.id));
      state.rules = state.rules.filter(rule => !dropped.has(rule.id));
      state.proposals = state.proposals.filter(proposal => !dropped.has(proposal.ruleId));
    }),
    approve: (id: string) => deliver(id, true),
    ownerSent: () => store.change(state => { if (state.automatic) state.automatic = 0; }),
    pause() { stopped = true; return store.change(state => { state.paused = true; }); },
    async resume() { await store.change(state => { state.paused = false; state.pausedSites = []; }); stopped = false; },
    purge: () => store.change(() => undefined),
  };
}
