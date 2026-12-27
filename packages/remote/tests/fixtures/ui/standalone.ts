import { mountRemote } from '../../../src/ui/catalogue/index.ts';
import type { RemoteOptions } from '../../../src/ui/catalogue/index.ts';

/** A standalone terminal caller alongside Remote. The page itself never exposes these controls. */
export function mountWithTerminal(root: HTMLElement, options: Required<Pick<RemoteOptions, 'terminal'>> & RemoteOptions) {
  const page = root.ownerDocument.createElement('div');
  root.append(page);
  return mountRemote(page, {
    ...options,
    terminal(host, callbacks) {
      const panel = host.closest('section')!.parentElement!;
      panel.id = 'terminal-panel';
      panel.hidden = false;
      root.append(panel);
      return options.terminal(host, callbacks);
    },
  });
}
