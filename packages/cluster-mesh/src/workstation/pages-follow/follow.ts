import type { FollowAnswer } from "./question.js";

export const FOLLOW_POLL_MS = 15_000;
export const FOLLOW_NO_ANSWER_LIMIT_MS = 10 * 60_000;
export const FOLLOW_LIFETIME_MS = 110 * 60_000;

export interface FollowNotice { readonly waiting: number; readonly latest: number }

export interface FollowDeps {
  readonly now?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly ask: (stored: number, signal: AbortSignal) => Promise<FollowAnswer>;
  readonly write: (notice: FollowNotice) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly once?: boolean;
  /** Called once, at the first 200 or `follow_unknown`: the start check has passed. */
  readonly onFirstContact?: (answer: FollowAnswer) => void;
  /** Called after a successful write, before the receipt question. */
  readonly onNotice?: (notice: FollowNotice) => void;
}

/** One step at a time: ask, wait, ask. The timer is cleared on stop, so nothing is left open. */
function defaultWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run the follow loop until one of the contract endings. One loop, one step at a
 * time; the receipt after a `--once` write is never cut by the lifetime limit.
 */
export async function runFollow(deps: FollowDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? defaultWait;
  const signal = deps.signal ?? new AbortController().signal;
  const startedAt = now();
  const noAnswerDeadline = startedAt + FOLLOW_NO_ANSWER_LIMIT_MS;
  const lifetimeDeadline = startedAt + FOLLOW_LIFETIME_MS;
  let stored = 0;
  let seen200 = false;
  let firstContact = false;
  let passing = 0;
  let badTimes = 0;
  let writeFailures = 0;
  let receipt = false;
  const askOnce = async (): Promise<FollowAnswer> => {
    try { return await deps.ask(stored, signal); }
    catch { return { kind: signal.aborted ? "aborted" : "passing" }; }
  };
  for (;;) {
    if (signal.aborted) return 0;
    if (!receipt) {
      if (!seen200 && now() >= noAnswerDeadline) return 1;
      if (now() >= lifetimeDeadline) return 0;
    }
    const answer = await askOnce();
    if (answer.kind === "aborted" || signal.aborted) return 0;
    if (receipt) {
      if (answer.kind === "ok") return 0;
      if (answer.kind === "passing" || answer.kind === "bad_time") {
        passing += 1;
        if (passing >= 3) return 0;
        await wait(passing === 1 ? FOLLOW_POLL_MS : 30_000, signal);
        continue;
      }
      return 0;
    }
    if (answer.kind === "ok") {
      passing = 0;
      badTimes = 0;
      seen200 = true;
      if (!firstContact) { firstContact = true; deps.onFirstContact?.(answer); }
      stored = Math.max(stored, answer.stored);
      let wrote = false;
      if (answer.state === "on" && answer.waiting > 0 && answer.latest > stored) {
        try { await deps.write({ waiting: answer.waiting, latest: answer.latest }); wrote = true; }
        catch { writeFailures += 1; if (writeFailures >= 4) return 1; }
      }
      if (wrote) {
        writeFailures = 0;
        stored = answer.latest;
        deps.onNotice?.({ waiting: answer.waiting, latest: answer.latest });
        if (deps.once) { receipt = true; passing = 0; continue; }
      }
      await wait(FOLLOW_POLL_MS, signal);
      continue;
    }
    if (answer.kind === "unknown") {
      passing = 0;
      badTimes = 0;
      if (!firstContact) { firstContact = true; deps.onFirstContact?.(answer); }
      if (seen200) return 1;
      await wait(FOLLOW_POLL_MS, signal);
      continue;
    }
    if (answer.kind === "bad_time") {
      passing = 0;
      badTimes += 1;
      if (badTimes >= 3) return 1;
      await wait(FOLLOW_POLL_MS, signal);
      continue;
    }
    if (answer.kind === "passing") {
      badTimes = 0;
      passing += 1;
      if (!seen200 && passing >= 3) return 1;
      await wait(passing === 1 ? FOLLOW_POLL_MS : passing === 2 ? 30_000 : 60_000, signal);
      continue;
    }
    return 1;
  }
}
