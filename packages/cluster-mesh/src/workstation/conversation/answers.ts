import { isSxRecord, TRUNK_DAY1_RECORD_MAX_BYTES, trunkRecordJcsBytes, type SxDelivery, type SxPermission } from '../../trunk/index.js';
import { SEND_ANSWERS, type QuestionShape } from './approval.js';
import { claudeSource, sameClaudeSource, type ClaudeSession } from './claude-session.js';
import type { ConversationChannel } from './journal.js';
import type { AnswerFile, LiveReader } from './live-files.js';
import type { WaitNotices } from './wait-notices.js';

type Outcome = Pick<SxDelivery, 'disposition' | 'reason'>;
const refused = (reason: string): Outcome => ({ disposition: 'refused', reason });
const lost = 'control-lost';
const stale = 'stale-request';

function valid(record: SxPermission, questions: QuestionShape[]): boolean {
  if (record.words !== undefined || (record.decision !== 'allow' && record.decision !== 'deny')) return false;
  if (!isSxRecord(record) || trunkRecordJcsBytes(record).byteLength > TRUNK_DAY1_RECORD_MAX_BYTES) return false;
  if (record.decision === 'deny' || !questions.length) return record.answers === undefined;
  return record.answers?.length === questions.length && questions.every(({ optionCount, multiSelect }, i) => {
    const { options, words } = record.answers![i]!;
    if (words !== undefined) return options.length === 0;
    return (multiSelect || options.length === 1) && options.every(index => index < optionCount);
  });
}

/** Keep the deadline independent of a slow or lost host reply. The inode
 * must reach the hook's confirmation name to prove a decision was returned. */
function observe(file: AnswerFile, signal: AbortSignal, current: () => boolean, renew: () => Promise<boolean>,
  budgetEnd: number): Promise<Outcome> {
  return new Promise(resolve => {
    let done = false;
    let checking = false;
    let retracting = false;
    const retract = () => { retracting = true; check(lost); };
    const abort = () => check(lost, true);
    const expired = () => performance.now() >= budgetEnd;
    const remaining = Math.ceil(budgetEnd - performance.now());
    const expiry = remaining < 2000 ? setTimeout(retract, Math.max(0, remaining)) : undefined;
    const deadline = setTimeout(() => check(expired() ? lost : 'not-taken', true), 2000);
    const poll = setInterval(() => {
      if (retracting) return check(lost);
      if (check()) return;
      if (expired() || !current()) return retract();
      if (checking) return;
      checking = true;
      void renew().then(ok => { checking = false; if (!ok) retract(); }, retract);
    }, 50);
    function check(reason?: string, stop = false) {
      if (done) return true;
      const state = file.check(!!reason, stop);
      if (!state) return false;
      done = true;
      clearTimeout(expiry);
      clearTimeout(deadline);
      clearInterval(poll);
      signal.removeEventListener('abort', abort);
      if (state === 'taken') resolve({ disposition: 'applied', reason: 'taken' });
      else if (state === 'back') resolve(refused(reason ?? 'not-taken'));
      else resolve({ disposition: 'uncertain', reason: 'unproved' });
      return true;
    }
    if (signal.aborted) abort();
    else if (!check()) {
      signal.addEventListener('abort', abort, { once: true });
      if (expired()) retract();
    }
  });
}

export async function deliver(record: SxPermission, channel: ConversationChannel, signal: AbortSignal,
  live: LiveReader | undefined, notices: WaitNotices | undefined, session: ClaudeSession | null,
  find: (pid: number, prior: ClaudeSession) => Promise<ClaudeSession | null>, now: () => number,
  reserve: () => boolean,
): Promise<Outcome> {
  if (!SEND_ANSWERS || !channel.withLease || !record.epoch || !record.grantExpiresAtMs ||
      signal.aborted || !await channel.allowed(session && claudeSource(session))) return refused(lost);
  if (!live || !notices || !session || !notices.current(record.requestId, now())) return refused(stale);
  const latest = await find(channel.pid, session);
  if (!latest || !sameClaudeSource(latest, session)) return refused(stale);
  const source = claudeSource(session);
  if (!await channel.allowed(source)) return refused(lost);
  // The hook can refresh the same request by rename during the session lookup.
  const ask = await live.readAsk() ?? await live.readAsk();
  if (!ask || signal.aborted) return refused(stale);
  const questions = notices.match(latest, ask, record, now());
  if (questions === null) return refused(stale);
  if (!valid(record, questions)) return refused('invalid-answer');
  const { requestId: id, argsDigest: digest, decision, answers } = record;
  const lease = channel.withLease.bind(channel);
  const current = () => !signal.aborted && notices.current(id, now());
  const renew = async () => await channel.allowed(source) && current() && lease(record, () => {});
  if (!await channel.allowed(source)) return refused(lost);
  return new Promise<Outcome>(resolve => {
    let settled = false;
    const failed = () => { settled = true; resolve(refused(lost)); };
    void lease(record, remainingMs => {
      if (settled || signal.aborted) return;
      settled = true;
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) return resolve(refused(lost));
      const budgetEnd = performance.now() + remainingMs;
      if (notices.match(latest, ask, record, now()) === null) return resolve(refused(stale));
      const expiresAtMs = now() + remainingMs;
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) return resolve(refused(lost));
      if (!reserve()) return resolve(refused('not-taken'));
      const file = live.publish(ask, id, JSON.stringify({ v: 2, id, digest, decision, answers, expiresAtMs }));
      if (typeof file === 'string') return resolve(refused(file));
      // Start watching synchronously. A slow or failed lease reply cannot
      // delay retraction or override an observed handoff. No I/O can throw here.
      resolve(observe(file, signal, current, renew, budgetEnd).catch(() => ({ disposition: 'uncertain', reason: 'unproved' })));
    }).then(failed, failed);
  });
}
