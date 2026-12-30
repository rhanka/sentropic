<script lang="ts">
  import type { Locale } from '../i18n/text.ts';
  import type { ModelSettings } from './contract.ts';
  import { words } from './words.ts';
  import SettingsMenu from './SettingsMenu.svelte';

  let { locale, settings, locked }: { locale: Locale; settings: ModelSettings; locked: boolean } = $props();
  const labels = $derived(words(locale));
  const selected = $derived(settings.models.find(item => item.id === settings.modelId));
  const level = $derived(selected?.levels?.find(item => item.id === settings.effortId));
  const groups = $derived.by(() => {
    const providers = new Set(settings.models.map(item => item.provider));
    return [...providers].map(provider => ({ provider, entries: settings.models.filter(item => item.provider === provider) }));
  });
  let updating = $state(false);
  let result = $state.raw<Awaited<ReturnType<NonNullable<ModelSettings['select']>>>>();
  const editable = $derived(!!settings.select && !locked && !updating);
  async function request(model: string, effort?: string) {
    if (!editable || !settings.select) return;
    const item = settings.models.find(entry => entry.id === model);
    if (!item || (effort !== undefined && (item !== selected || !item.levels?.some(entry => entry.id === effort)))) return;
    updating = true;
    result = undefined;
    try {
      result = await settings.select(effort === undefined ? { model } : { model, effort });
    } catch {
      result = { status: 'unknown' };
    } finally {
      updating = false;
    }
  }
</script>

<SettingsMenu label={labels.model} model {groups} value={selected?.id} display={selected?.label ?? labels.unknownSetting}
  choose={editable ? id => void request(id) : undefined}/>
{#if selected?.levels?.length}
  <SettingsMenu label={labels.effort} groups={[{ entries: selected.levels }]} value={level?.id}
    display={level?.label ?? labels.unknownSetting}
    choose={editable ? id => { if (selected) void request(selected.id, id); } : undefined}/>
{/if}
{#if result}
  <span role="status">{result.status === 'refused' ? labels.declined + ' ' + result.reason
    : result.status === 'unknown' ? labels.unconfirmed : labels[result.status]}</span>
{/if}

<style>
  span { font: var(--remote-chat-detail) var(--st-font-sans); overflow-wrap: anywhere; }
</style>
