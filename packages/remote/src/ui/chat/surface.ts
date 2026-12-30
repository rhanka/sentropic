import type { ConversationProps } from './contract.ts';
import type { Commands } from './commands.ts';
import type { MessageKey } from '../i18n/messages.ts';
import type { ThreadSurface } from './thread.ts';

type Terminal = ConversationProps['terminal'];
interface Surface {
  thread: ThreadSurface;
  composer(parent: HTMLElement, commands: Commands): {
    focus(): void;
    /** `partial`: its turns are here, and the next ones may not come. */
    render(closed: boolean, hasStatus: boolean, live: boolean, partial: boolean, approval: MessageKey): void;
  };
  answer(current: () => boolean, choose: () => void): void;
}

// The session creates both controls synchronously. Bind only this mount, without
// changing the session API or sharing the renderer between simultaneous views.
const mounts = new WeakMap<HTMLElement, Surface>();
export const surfaceOf = (parent: HTMLElement) => mounts.get(parent);

export function attach(parent: HTMLElement, terminal: Terminal, view: Pick<Surface, 'thread' | 'composer'>) {
  let duringChoice: (() => boolean) | undefined;
  mounts.set(parent, {
    ...view,
    answer(current, choose) {
      if (!current()) return;
      duringChoice = current;
      try { choose(); } finally { duringChoice = undefined; }
    },
  });
  return {
    detach: () => mounts.delete(parent),
    terminal: {
      ...terminal,
      withControl(run, dropped, afterEpoch, looked) {
        // The grant can arrive after the source changed its offer.
        const current = duringChoice;
        terminal.withControl(() => current && !current() ? dropped() : run(), dropped, afterEpoch, looked);
      },
    } satisfies Terminal,
  };
}
