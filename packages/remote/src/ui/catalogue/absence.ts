import type { MessageKey } from '../i18n/messages.ts';

/** This page waits this long for a workstation that is gone. After it, a person has to start Remote again there. */
export const GONE_MS = 120_000;

/** What is said of a workstation that is gone. */
export type Absence = Extract<MessageKey, 'workstation.gone' | 'workstation.late'>;

/**
 * Since when this page sees each workstation gone. On one that is already gone, a page that opens counts from there.
 * `late`: a workstation did not come back in time.
 */
export function absences(late: () => void) {
  const since = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function wait() {
    clearTimeout(timer);
    const left = Math.min(...[...since.values()].map((at) => at + GONE_MS - Date.now()).filter((ms) => ms > 0));
    if (left === Infinity) return;
    timer = setTimeout(() => { wait(); late(); }, left);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  return {
    /** The ones that are gone now. The others are there, or the site does not say. */
    see(gone: readonly string[]) {
      const known = since.size;
      for (const name of since.keys()) if (!gone.includes(name)) since.delete(name);
      const kept = since.size;
      for (const name of gone) if (!since.has(name)) since.set(name, Date.now());
      if (kept !== known || since.size !== kept) wait();
    },
    told(name: string): Absence | undefined {
      const at = since.get(name);
      return at === undefined ? undefined : Date.now() - at < GONE_MS ? 'workstation.gone' : 'workstation.late';
    },
    dispose() { clearTimeout(timer); },
  };
}
