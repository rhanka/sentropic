<script lang="ts">
  import { Button } from '@sentropic/design-system-svelte';
  import { publicAccessCopy as copy } from '../../../core/src/public-access-copy.ts';
  import { translate } from './locale.ts';

  let { mode = 'confirm', onaccept, ondismiss, busy = false, danger = false, size = 'md', submit,
    acceptLabel, acceptDescribedBy, acceptBusy }: {
    mode?: 'confirm' | 'retry' | 'message';
    onaccept?: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
    ondismiss: () => void;
    busy?: boolean;
    danger?: boolean;
    size?: 'sm' | 'md';
    submit?: { form: string; label: string; disabled: boolean };
    acceptLabel?: string;
    acceptDescribedBy?: string;
    acceptBusy?: boolean;
  } = $props();
</script>

{#if submit}
  <Button type="submit" form={submit.form} disabled={busy || submit.disabled}>{submit.label}</Button>
{:else if mode !== 'message'}
  <Button {size} variant={danger ? 'danger' : 'primary'} aria-disabled={busy}
    aria-label={acceptLabel} aria-describedby={acceptDescribedBy} aria-busy={acceptBusy}
    onclick={(event) => { if (!busy) onaccept?.(event); }}>
    {mode === 'confirm' ? $translate(...copy.confirm) : $translate(...copy.retry)}
  </Button>
{/if}
<Button {size} variant="secondary" data-modal-initial-focus={submit ? undefined : ''} aria-disabled={busy}
  onclick={() => { if (!busy) ondismiss(); }}>
  {mode === 'confirm' ? $translate(...copy.cancel) : $translate(...copy.dismiss)}
</Button>
