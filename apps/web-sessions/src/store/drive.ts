import type { DriveRule } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { driveDayMs, ruleDecision } from '../../../../packages/llm-mesh/src/sessions/rules.js';
import { browser } from '../browser.js';
import { retentionMs } from './db.js';

type Phase = 'queued' | 'ask' | 'waiting' | 'sending' | 'sent' | 'uncertain' | 'refused';
export type DriveProposal = {
  id: string; ruleId: string; text: string; observedAt: number; phase: Phase;
  chargedAt?: number; replyTo?: string; hop?: 1 | 2 | 3;
  approved?: boolean;
};
export type DriveState = { rules: DriveRule[]; proposals: DriveProposal[]; automatic: number; paused: boolean; pausedSites: string[] };
const initial = (): DriveState => ({ rules: [], proposals: [], automatic: 0, paused: false, pausedSites: [] });
const pending = (proposal: DriveProposal) => ['queued', 'waiting', 'ask'].includes(proposal.phase);

export function createDriveStore(now = Date.now, list?: () => Promise<readonly { id: string }[]>) {
  const read = async () => (await browser.storage.local.get('drive')).drive ?? initial();
  async function sweep(state: DriveState) {
    if (!list || !state.rules.length) return false;
    const existing = new Set((await list()).map(({ id }) => id));
    const dropped = new Set(state.rules.filter(rule => !existing.has(rule.from) || !existing.has(rule.to)).map(rule => rule.id));
    if (!dropped.size) return false;
    state.rules = state.rules.filter(rule => !dropped.has(rule.id));
    state.proposals = state.proposals.filter(row => !dropped.has(row.ruleId));
    return true;
  }
  async function change<T>(modify: (state: DriveState) => T | Promise<T>) {
    return navigator.locks.request('web-sessions:drive', async () => {
      const state = await read();
      await sweep(state);
      state.proposals = state.proposals.filter(proposal => proposal.observedAt + retentionMs > now());
      const result = await modify(state);
      await browser.storage.local.set({ drive: state });
      return result;
    });
  }
  const ready = navigator.locks.request('web-sessions:drive', async () => {
    const state = await read();
    const interrupted = state.proposals.filter(proposal => proposal.phase === 'sending');
    if (!interrupted.length) return;
    for (const proposal of interrupted) {
      proposal.phase = 'uncertain';
      proposal.text = '';
    }
    await browser.storage.local.set({ drive: state });
  });

  return {
    async read() {
      await ready;
      return navigator.locks.request('web-sessions:drive', async () => {
        const state = await read();
        if (await sweep(state)) await browser.storage.local.set({ drive: state });
        return state;
      });
    },
    async change<T>(modify: (state: DriveState) => T | Promise<T>) { await ready; return change(modify); },
    async enqueue(proposal: DriveProposal) {
      await ready;
      return change(state => {
        if (state.proposals.some(row => row.id === proposal.id)
          || !state.rules.some(rule => rule.id === proposal.ruleId && Date.parse(rule.until) > now())) return false;
        state.proposals.push(proposal);
        return true;
      });
    },
    async reserve(id: string, approved: boolean, sites: readonly string[], requiresApproval = false) {
      await ready;
      return change(state => {
        const proposal = state.proposals.find(row => row.id === id);
        if (!proposal || !pending(proposal) || (!approved && proposal.phase !== 'queued')) return;
        const rule = state.rules.find(row => row.id === proposal.ruleId);
        if (!rule) return;
        if (state.paused || sites.some(site => state.pausedSites.includes(site))) {
          proposal.phase = 'waiting';
          return;
        }
        const time = now();
        const today = Math.floor(time / driveDayMs) * driveDayMs;
        const used = state.proposals.filter(row => row.ruleId === rule.id && (row.chargedAt ?? -1) >= today).length;
        const decision = ruleDecision(requiresApproval ? { ...rule, mode: 'ask' } : rule, used, state.automatic, time, approved);
        if (typeof decision !== 'number') {
          proposal.phase = decision === 'ask' ? 'ask' : decision === 'limit' ? 'waiting' : 'refused';
          return;
        }
        proposal.phase = 'sending';
        proposal.chargedAt = time;
        proposal.hop = decision;
        proposal.approved = approved;
        state.automatic = approved ? 0 : decision;
        return { proposal, rule, hop: decision };
      });
    },
    async settle(id: string, phase: 'waiting' | 'sent' | 'uncertain' | 'refused', replyTo?: string) {
      await ready;
      return change(state => {
        const row = state.proposals.find(proposal => proposal.id === id && proposal.phase === 'sending');
        if (!row) return;
        row.phase = phase;
        row.replyTo = replyTo;
        if (phase === 'waiting' || phase === 'refused') delete row.chargedAt;
        if (phase === 'sent' || phase === 'uncertain') row.text = '';
      });
    },
  };
}
