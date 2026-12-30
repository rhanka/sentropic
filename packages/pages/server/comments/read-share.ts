// Simultaneous identical reads of one reader share one store read. Each member still passed its own rights
// check before calling here; the key carries that reader and session. A generation starts when its work is
// invoked, never when it is created: members arriving before that join it, members arriving after wait for
// it to settle and start the next one, so a write committed before a member arrived is in what it reads.
interface SharedResult { status: number; headers: Headers; bytes: Uint8Array<ArrayBuffer> }
interface Member { leave(): void }
interface Entry { started: boolean; members: Set<Member>; controller: AbortController;
  done: Promise<SharedResult>; resolve(result: SharedResult): void; reject(error: unknown): void }
const abortError = () => new DOMException('The operation was aborted', 'AbortError');
/** Reads the body once, so every waiter can be given a fresh Response with the whole body. */
const materialise = async (response: Response): Promise<SharedResult> =>
  ({ status: response.status, headers: new Headers(response.headers), bytes: new Uint8Array(await response.arrayBuffer()) });
const mint = (shared: SharedResult) => new Response(shared.bytes.byteLength ? shared.bytes.slice() : null,
  { status: shared.status, headers: new Headers(shared.headers) });
/** Waits for a generation to settle, unless this member goes away first; `leave` then drops it from the generation. */
async function untilSettled<T>(done: Promise<T>, signal?: AbortSignal, leave?: () => void): Promise<T> {
  if (!signal) return done;
  if (signal.aborted) { leave?.(); throw signal.reason ?? abortError(); }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([done, new Promise<never>((_, reject) => {
      onAbort = () => { leave?.(); reject(signal.reason ?? abortError()); };
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}
export interface ReadShare {
  /** Runs `work` as the leader of the generation for `key`, joins the pending one, or waits for the started one. */
  run(key: string, signal: AbortSignal | undefined, work: (signal: AbortSignal, begin: () => void) => Promise<Response>): Promise<Response>;
  readonly size: number; // generations currently kept, so a settled one is provably gone
}
export function createReadShare(): ReadShare {
  const entries = new Map<string, Entry>();
  function join(entry: Entry, key: string, signal?: AbortSignal): Member {
    let onAbort: (() => void) | undefined;
    const member: Member = { leave() {
      signal?.removeEventListener('abort', onAbort as () => void);
      if (entry.members.delete(member) && entry.members.size === 0) {
        entry.controller.abort(abortError());
        if (entries.get(key) === entry) entries.delete(key);
        entry.reject(abortError());
      }
    } };
    onAbort = () => member.leave(); entry.members.add(member);
    signal?.addEventListener('abort', onAbort, { once: true });
    return member;
  }
  async function runGeneration(key: string, signal: AbortSignal | undefined,
    work: (signal: AbortSignal, begin: () => void) => Promise<Response>): Promise<Response> {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? abortError();
        const existing = entries.get(key);
        if (existing?.started) { await untilSettled(existing.done.catch(() => undefined), signal); continue; }
        if (existing) {
          const member = join(existing, key, signal);
          try { return mint(await untilSettled(existing.done, signal, () => member.leave())); }
          finally { member.leave(); }
        }
        let resolve!: (result: SharedResult) => void;
        let reject!: (error: unknown) => void;
        const done = new Promise<SharedResult>((res, rej) => { resolve = res; reject = rej; });
        done.catch(() => undefined);
        const entry: Entry = { started: false, members: new Set(), controller: new AbortController(), done, resolve, reject };
        entries.set(key, entry);
        const member = join(entry, key, signal);
        try {
          await Promise.resolve(); // one turn for the same burst to join, before the work is invoked
          if (!entry.members.size) throw abortError();
          const shared = await materialise(await work(entry.controller.signal, () => { entry.started = true; }));
          if (entries.get(key) === entry) entries.delete(key);
          entry.resolve(shared);
          return mint(shared);
        } catch (error) {
          if (entries.get(key) === entry) entries.delete(key);
          entry.reject(error);
          throw error;
        } finally { member.leave(); }
      }
  }
  // A member that is already over rejects before its caller can attach a handler (it may
  // legitimately do so a turn later, once it has seen the store was not read); the tap keeps
  // that rejection from surfacing as unhandled, while every awaiter still sees it. The shared
  // generation promise is tapped the same way inside runGeneration.
  return { get size() { return entries.size; },
    run(key, signal, work) {
      const result = runGeneration(key, signal, work);
      result.catch(() => undefined);
      return result;
    } };
}
