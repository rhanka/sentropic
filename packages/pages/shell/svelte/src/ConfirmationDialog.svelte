<script lang="ts">
  import { Modal } from '@sentropic/design-system-svelte';
  import { CircleAlert, Trash2 } from '@lucide/svelte';
  import type { Component, ComponentProps, Snippet } from 'svelte';
  import DialogActions from './DialogActions.svelte';

  const Confirmation = Modal as Component<ComponentProps<typeof Modal> & { headingIcon: Snippet; restoreFocus: boolean }>;
  let { title, description, describedBy, busy = false, danger = false, dismissible = true, onaccept, oncancel, children }: {
    title: string;
    description?: string;
    describedBy?: string;
    busy?: boolean;
    danger?: boolean;
    dismissible?: boolean;
    onaccept: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
    oncancel: () => void;
    children?: Snippet;
  } = $props();
</script>

<Confirmation open class="pages-modal pages-confirm" role="alertdialog" {title} {description}
  aria-describedby={describedBy} restoreFocus={false} dismissible={dismissible && !busy} onclose={oncancel}>
  {#snippet headingIcon()}
    {#if danger}<Trash2 size={20} aria-hidden="true" />{:else}<CircleAlert size={20} aria-hidden="true" />{/if}
  {/snippet}
  {@render children?.()}
  {#snippet footer()}
    <DialogActions {busy} {danger} {onaccept} ondismiss={oncancel} />
  {/snippet}
</Confirmation>
