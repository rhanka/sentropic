<script lang="ts">
  import { tick } from 'svelte';
  import { Button, Modal } from '@sentropic/design-system-svelte';
  import { messages } from '../../i18n/messages.ts';
  import type { Locale } from '../../i18n/text.ts';
  import type { Screen } from './index.ts';

  let { locale, warning }: { locale: Locale; warning: NonNullable<Screen['warning']> } = $props();
  const id = $props.id();
  const cancel = () => warning.decide();
  // Modal focuses its close button at mount. Offer it once Cancel has focus.
  let dismissible = $state(false);
  function focusCancel(button: HTMLButtonElement) {
    void tick().then(() => {
      if (!button.isConnected) return;
      button.focus({ preventScroll: true });
      dismissible = true;
    });
  }
</script>

<Modal open class="claude-warning" title={messages['claude.switch'][locale]} aria-describedby={id}
  preventDismiss={!dismissible} closeLabel={messages['account.close'][locale]} onclose={cancel}>
  <p {id}>{messages['claude.warning'][locale].replace('{name}', warning.target.name)}</p>
  <div class="actions">
    <Button size="sm" onclick={() => warning.decide(true)}>{messages['claude.allow'][locale]}</Button>
    <Button size="sm" variant="secondary" onclick={() => warning.decide(false)}>{messages['claude.without'][locale]}</Button>
    <Button size="sm" variant="ghost" {@attach focusCancel} onclick={cancel}>{messages['claude.cancel'][locale]}</Button>
  </div>
</Modal>

<style>
  :global(.claude-warning.st-modal) {
    --st-component-overlay-radius: 0;
    --st-component-button-anatomy-shape-radius: 0;
    --st-component-button-anatomy-density-sm-fontSize: .75rem;
    max-width: min(22rem, calc(100vw - 2rem)); padding: .875rem; gap: .5rem;
    font-size: .8125rem; overflow-wrap: anywhere;
  }
  :global(.claude-warning .st-modal__header) { align-items: center; }
  :global(.claude-warning .st-modal__title) { font-size: .9375rem; }
  :global(.claude-warning .st-modal__close) { min-width: 44px; min-height: 44px; border: 0; border-radius: 0; }
  .actions { display: grid; gap: .375rem; margin-top: .875rem; }
  .actions :global(.st-button) { min-height: 44px; white-space: normal; padding-block: .375rem; }
</style>
