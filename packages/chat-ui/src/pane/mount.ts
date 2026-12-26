import { flushSync, mount, unmount } from 'svelte';
import PaneHost from './PaneHost.svelte';
import type { PortfolioPaneProps } from './props.js';

export type PaneHandle = {
  /** Replaces the given properties and keeps the others. The page is drawn when it returns. */
  update(next: Partial<PortfolioPaneProps>): void;
  /** Removes the pane and its listeners. */
  unmount(): Promise<void>;
};

/** Mounts the pane in a page that has no Svelte. The page brings `pane.css` as a file. */
export function mountPortfolioPane(target: Element, props: PortfolioPaneProps): PaneHandle {
  const host = mount(PaneHost, { target, props: { initial: props } });
  flushSync();
  return {
    update(next) {
      host.update(next);
      flushSync();
    },
    unmount: () => unmount(host),
  };
}
