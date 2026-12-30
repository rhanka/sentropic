<script lang="ts">
  import { Modal } from '@sentropic/design-system-svelte';
  import { CircleAlert, Trash2 } from '@lucide/svelte';
  import type { Component, ComponentProps, Snippet } from 'svelte';
  import DialogActions from './DialogActions.svelte';

  const Confirmation = Modal as Component<ComponentProps<typeof Modal> & { headingIcon: Snippet; restoreFocus: boolean }>;
  let { title, description, busy = false, danger = false, onaccept, oncancel, children }: {
    title: string;
    description?: string;
    busy?: boolean;
    danger?: boolean;
    onaccept: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
    oncancel: () => void;
    children?: Snippet;
  } = $props();
</script>

<Confirmation open class="pages-modal pages-confirm" role="alertdialog" {title} {description}
  restoreFocus={false} dismissible={!busy} onclose={oncancel}>
  {#snippet headingIcon()}
    {#if danger}<Trash2 size={20} aria-hidden="true" />{:else}<CircleAlert size={20} aria-hidden="true" />{/if}
  {/snippet}
  {@render children?.()}
  {#snippet footer()}
    <DialogActions {busy} {danger} {onaccept} ondismiss={oncancel} />
  {/snippet}
</Confirmation>
