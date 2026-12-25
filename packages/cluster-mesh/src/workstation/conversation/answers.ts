import type { SxDelivery, SxPermission } from '../../trunk/index.js';
import { SEND_ANSWERS } from './approval.js';
import type { ClaudeSession } from './claude-session.js';
import type { ConversationChannel } from './journal.js';
import type { AnswerFile, LiveReader } from './live-files.js';
import type { WaitNotices } from './wait-notices.js';

type Outcome = Pick<SxDelivery, 'disposition' | 'reason'>;
const refused = (reason: string): Outcome => ({ disposition: 'refused', reason });
const lost = 'control-lost';
const stale = 'stale-request';

function valid(record: SxPermission, count: number): boolean {
  if (record.words !== undefined || (record.decision !== 'allow' && record.decision !== 'deny')) return false;
  if (record.decision === 'deny' || count === 0) return !record.answers;
  const [entry] = record.answers ?? [];
  return !!entry && record.answers?.length === 1 && entry.words === undefined &&
    entry.options.length === 1 && Number.isSafeInteger(entry.options[0]) && entry.options[0] >= 0 && entry.options[0] < count;
}

/** Keep the deadline independent of a slow or lost host reply. Only the
 * two names of our inode prove who took the published file. */
function observe(file: AnswerFile, signal: AbortSignal, current: () => boolean, renew: () => Promise<boolean>): Promise<Outcome> {
  return new Promise(resolve => {
    let done = false;
    let checking = false;
    const abort = () => check(lost);
    const deadline = setTimeout(() => check('not-taken'), 2000);
    const poll = setInterval(() => {
      if (check()) return;
      if (!current()) return abort();
      if (checking) return;
      checking = true;
      void renew().then(ok => { checking = false; if (!ok) abort(); }, abort);
    }, 50);
    function check(retract?: string) {
      if (done) return true;
      const state = file.check(!!retract);
      if (!state) return false;
      done = true;
      clearTimeout(deadline);
      clearInterval(poll);
      signal.removeEventListener('abort', abort);
      if (state === 'taken') resolve({ disposition: 'applied', reason: 'taken' });
      else if (state === 'back') resolve(refused(retract ?? 'not-taken'));
      else resolve({ disposition: 'uncertain', reason: 'unproved' });
      return true;
    }
    if (signal.aborted) abort();
    else if (!check()) signal.addEventListener('abort', abort, { once: true });
  });
}

export async function deliver(record: SxPermission, channel: ConversationChannel, signal: AbortSignal,
  live: LiveReader | undefined, notices: WaitNotices | undefined, session: ClaudeSession | null,
  find: (pid: number, prior: ClaudeSession) => Promise<ClaudeSession | null>, now: () => number,
  reserve: () => boolean,
): Promise<Outcome> {
  if (!SEND_ANSWERS || !channel.withLease || !record.epoch || !record.grantExpiresAtMs ||
      record.grantExpiresAtMs <= now() || signal.aborted || !await channel.allowed()) return refused(lost);
  if (!live || !notices || !session || !notices.current(record.requestId, now())) return refused(stale);
  const latest = await find(channel.pid, session);
  if (!latest || latest.pid !== session.pid || latest.procStart !== session.procStart ||
      latest.cwd !== session.cwd || latest.sessionId !== session.sessionId ||
      latest.transcript?.ino !== session.transcript?.ino || latest.transcript?.dev !== session.transcript?.dev) {
    return refused(stale);
  }
  // The hook can refresh the same request by rename during the session lookup.
  const ask = await live.readAsk() ?? await live.readAsk();
  if (!ask || signal.aborted) return refused(stale);
  const options = notices.match(latest, ask, record, now());
  if (options === null) return refused(stale);
  if (!valid(record, options)) return refused('invalid-answer');
  const { requestId: id, argsDigest: digest, decision, answers } = record;
  const body = JSON.stringify({ v: 1, id, digest, decision, answers });
  const lease = channel.withLease.bind(channel);
  const current = () => !signal.aborted && notices.current(id, now()) && record.grantExpiresAtMs! > now();
  const renew = async () => await channel.allowed() && current() && lease(record, () => {});
  return new Promise<Outcome>(resolve => {
    let settled = false;
    const failed = () => { settled = true; resolve(refused(lost)); };
    void lease(record, () => {
      if (settled || signal.aborted || record.grantExpiresAtMs! <= now()) return;
      settled = true;
      if (notices.match(latest, ask, record, now()) === null) return resolve(refused(stale));
      if (!reserve()) return resolve(refused('not-taken'));
      const file = live.publish(ask, id, body);
      if (typeof file === 'string') return resolve(refused(file));
      // Start watching synchronously. A slow or failed lease reply cannot
      // delay retraction or override an observed handoff. No I/O can throw here.
      resolve(observe(file, signal, current, renew).catch(() => ({ disposition: 'uncertain', reason: 'unproved' })));
    }).then(failed, failed);
  });
}
