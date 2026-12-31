import { readFile } from 'node:fs/promises';
import type { Plugin } from 'esbuild';

// The components that packages/auth-ui/src imports from the design system.
const used = ['Alert', 'Button', 'Card', 'Collapsible', 'Input', 'Typography'];

/** Bundle the used components alone: the library index would compile every component of the library. */
export const designSystemParts: Plugin = {
  name: 'design-system-parts',
  setup(builder) {
    builder.onLoad({ filter: /design-system-svelte[\\/]dist[\\/]index\.js$/ }, async ({ path }) => {
      const index = await readFile(path, 'utf8');
      const contents = used.map((name) => {
        const line = index.match(new RegExp(`^export \\{ default as ${name} \\} from .+$`, 'm'))?.[0];
        if (!line) throw new Error(`The design system index does not export ${name}`);
        return line;
      }).join('\n');
      return { contents, loader: 'js' };
    });
  },
};
