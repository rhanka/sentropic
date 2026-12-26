<script lang="ts">
  import { untrack } from 'svelte';
  import PortfolioPane from './PortfolioPane.svelte';
  import type { PortfolioPaneProps } from './props.js';
  // The one reactive value that a host without Svelte replaces: see `mount.ts`.
  let { initial }: { initial: PortfolioPaneProps } = $props();
  let current = $state.raw(untrack(() => initial));
  export function update(next: Partial<PortfolioPaneProps>): void {
    current = { ...current, ...next };
  }
</script>

<PortfolioPane {...current} />
