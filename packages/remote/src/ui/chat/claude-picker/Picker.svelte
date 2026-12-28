<script lang="ts">
  import { tick } from 'svelte';
  import { Button } from '@sentropic/design-system-svelte';
  import { messages } from '../../i18n/messages.ts';
  import type { Locale } from '../../i18n/text.ts';
  import { words } from '../words.ts';
  import ModelMark from '../ModelMark.svelte';
  import SettingsMenu from '../SettingsMenu.svelte';
  import Warning from './Warning.svelte';
  import type { Level } from './contract.ts';
  import type { Screen } from './index.ts';

  let { locale, screen, last }: { locale: Locale; screen: Screen; last?: string } = $props();
  const labels = $derived(words(locale));
  const selection = $derived(screen.selection);
  const current = $derived(selection?.current ?? screen.retained);
  const model = $derived(current?.model);
  const level = $derived(current?.level);
  const alternatives = $derived(selection?.choices.filter(row => row.id !== model?.id)
    .map(row => ({ id: row.id, label: row.name })) ?? []);
  const levels = $derived(selection?.choices.find(row => row.id === model?.id)?.levels ?? []);
  const maxHelp = $derived(messages['claude.maxHelp'][locale]);
  const caption = $derived(messages['claude.session'][locale]);
  function effort(item: Level) {
    switch (item.token) {
      case 'low': case 'medium': case 'high': case 'xhigh': case 'max':
        return messages[`claude.${item.token}`][locale];
      default: return item.label;
    }
  }

  let group: HTMLDivElement;
  // Only move focus when a refresh actually removed the control the person was using.
  $effect.pre(() => {
    screen;
    if (!group?.contains(group.ownerDocument.activeElement)) return;
    void tick().then(() => {
      if (group?.isConnected && group.ownerDocument.activeElement === group.ownerDocument.body) {
        (group.querySelector<HTMLElement>('button:not(:disabled)') ?? group).focus({ preventScroll: true });
      }
    });
  });
</script>

<div class="picker" role="group" aria-label={caption} title={caption} tabindex="-1" bind:this={group}>
  {#if model}
    <div class="choices">
      <SettingsMenu label={labels.model} provider={model.provider.key} value={model.id} display={model.name}
        groups={alternatives.length ? [{ provider: model.provider.name, entries: alternatives }] : []}
        revision={selection?.revision} locked={screen.locked} choose={id => screen.choose({ model: id })}/>
      {#if selection && !levels.length}
        <span>{messages['claude.effortOff'][locale]}</span>
      {:else if level}
        <SettingsMenu label={labels.effort} value={level.token} display={effort(level)}
          help={level.token !== 'max' && levels.some(row => row.token === 'max') ? maxHelp : undefined}
          groups={levels.length ? [{ entries: levels.map(row => ({ id: row.token, label: effort(row) })) }] : []}
          revision={selection?.revision} locked={screen.locked} choose={token => screen.choose({ level: token })}/>
      {/if}
    </div>
    {#if level?.token === 'max'}<div class="help">{maxHelp}</div>{/if}
  {/if}
  <div role="status" aria-atomic="true">
    {#if model && (screen.status === 'inspected' || screen.status === 'applied')}
      <span class="st-visually-hidden">{caption} · {model.name}{level ? ' · ' + effort(level) : ''}</span>
    {/if}
    {#if screen.recover}
      {messages['claude.uncertain'][locale]} {messages['claude.menu'][locale]}
    {/if}
    {#if screen.status === 'unavailable'}
      <strong>{messages['claude.unavailable'][locale]}</strong>
      {#if !screen.reason}{messages['claude.noReply'][locale]}{/if}
    {:else if screen.status === 'refused' && !screen.reason}
      {messages['claude.unknownReason'][locale]}
    {:else if screen.status !== 'ready' && screen.status !== 'inspect' && screen.status !== 'busy' && screen.status !== 'uncertain'}
      {messages[`claude.${screen.status}`][locale]}
    {/if}
    {#if screen.reason && screen.status !== 'pending'}
      {messages[`claude.${screen.reason}`][locale]}
    {/if}
  </div>
  {#if screen.inspect}
    <div class="inspect">
      <Button variant="secondary" size="sm" aria-disabled={screen.locked || undefined}
        onclick={() => { if (!screen.locked) screen.choose({ inspect: true }); }}>
        {messages[screen.recover ? 'claude.check' : 'claude.load'][locale]}
      </Button>
      <span>{messages['claude.inspect'][locale]}</span>
    </div>
  {/if}
  {#if last}
    <div class="last">{messages['claude.last'][locale]} <ModelMark model={last}/><span>{last}</span></div>
  {/if}
  {#if screen.warning}
    <Warning {locale} warning={screen.warning}/>
  {/if}
</div>

<style>
  .picker { flex: 1; min-width: 0; padding-inline: .25rem; font-size: .6875rem; overflow-wrap: anywhere; }
  .choices, .inspect, .last { display: flex; align-items: center; gap: .375rem; }
  .choices :global(.session:not(:first-child)) { flex: none; max-width: 45%; }
  .last, .inspect, .help { color: var(--st-semantic-text-secondary); }
  .help { padding: 0 .25rem .25rem; }
  .last { padding-inline: .25rem; white-space: nowrap; }
  .last :global(svg) { flex: none; }
  .last span { overflow: hidden; text-overflow: ellipsis; }
  [role=status]:not(:empty) { font-size: .75rem; padding: .25rem; }
  [role=status] strong { display: block; font-weight: 600; }
  .inspect :global(.st-button) {
    min-height: 44px; flex: none; font-size: .6875rem; padding-inline: .5rem; border-radius: 0;
  }
  .inspect :global([aria-disabled]) { cursor: default; color: var(--st-semantic-text-secondary); }
  @media (max-width: 340px) {
    .inspect { flex-wrap: wrap; }
  }
</style>
