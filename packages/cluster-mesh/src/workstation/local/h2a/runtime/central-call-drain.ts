export const HANDOVER_CALL_CANCELLED = "handover_call_cancelled";

type Wait = "lock" | "io" | "child";
// Work must settle only after it can no longer produce effects. Rejecting with
// signal.reason acknowledges that the cancellation is safe to retry.
export type WaitFor = <T>(wait: Wait, budgetMs: number, run: (signal: AbortSignal, progress: () => void) => Promise<T>) => Promise<T>;
type Call = {
  tool: string;
  attachmentId: string;
  startedAt: number;
  phase: "lock" | "unclassified";
  waiting?: { kind: Wait; deadline: number; controller: AbortController };
};

export class CentralCallDrain {
  private readonly active = new Set<Call>();
  constructor(private readonly now = () => performance.now()) {}

  start(tool: string, attachmentId: string) {
    const call: Call = { tool, attachmentId, startedAt: Date.now(), phase: "lock" };
    this.active.add(call);
    const waitFor: WaitFor = async (kind, budgetMs, work) => {
      const controller = new AbortController();
      const waiting = { kind, deadline: this.now() + budgetMs, controller };
      call.waiting = waiting;
      const progress = () => { waiting.deadline = this.now() + budgetMs; };
      try { return await work(controller.signal, progress); }
      finally { if (call.waiting === waiting) delete call.waiting; }
    };
    return { waitFor, dispatch: () => { call.phase = "unclassified"; }, finish: () => this.active.delete(call) };
  }

  blockers() {
    return [...this.active].map(({ waiting, phase, ...call }) => ({ ...call, wait: waiting?.kind ?? phase }));
  }

  cancelExpired(): number {
    let cancelled = 0;
    for (const call of this.active) {
      const wait = call.waiting;
      if (!wait || wait.controller.signal.aborted || this.now() <= wait.deadline) continue;
      wait.controller.abort(new Error(HANDOVER_CALL_CANCELLED));
      cancelled++;
    }
    return cancelled;
  }
}
