<script lang="ts">
  import { CircleAlert, Clock, Eye, Globe, Lock } from '@lucide/svelte';
  import { Button, Select, Tag, Tooltip } from '@sentropic/design-system-svelte';
  import { translate } from './locale.ts';
  import { accessChoice, accessLabels, accessMarks, type AccessRequest, type VisibilityData } from './public-access.ts';

  let { access, request, onrequest }: {
    access: VisibilityData;
    request?: AccessRequest;
    onrequest: (choice: AccessRequest, opener: HTMLElement) => void;
  } = $props();
  const saved = $derived(accessChoice(access));
  const selected = $derived(request === 'neutral' || request === 'private' ? request : saved);
  const mark = $derived(accessMarks(access)[0]);
  const waiting = $derived(access.publicState === 'waiting');
  const refused = $derived(access.publicState === 'refused');
  const closed = $derived(refused && (access.pageReasons ?? access.reasons).some(({ code }) => code === 'administrator'));
  const label = $derived($translate(...accessLabels.general));
</script>

<li class="access-general" data-state={waiting || refused ? '' : undefined}>
  <span class="access-icon" data-alert={mark === 'alert' ? '' : undefined}>
    {#if mark === 'globe'}
      <Tooltip content={$translate(...accessLabels.globe)} role="img" aria-label={$translate(...accessLabels.globe)}>
        <Globe size={16} aria-hidden="true" />
      </Tooltip>
    {:else if mark === 'clock'}<Clock size={16} aria-hidden="true" />
    {:else if mark === 'alert'}<CircleAlert size={16} aria-hidden="true" />
    {:else}<Lock size={16} aria-hidden="true" />{/if}
  </span>
  <span class="access-label">{label}</span>
  <Select class="access-choice" size="sm" aria-label={label} value={selected} onchange={(event) => {
    const choice = event.currentTarget.value;
    if ((choice === 'private' || choice === 'neutral') && choice !== saved) onrequest(choice, event.currentTarget);
  }}>
    <option value="private">{$translate(...accessLabels.private)}</option>
    <option value="neutral">{$translate(...accessLabels.everyone)}</option>
  </Select>
  {#if waiting || refused}
    <div class="access-state">
      {#if waiting}<span class="share-detail" role="status">{$translate(...accessLabels.clock)}</span>
      {:else}
        <Tag tone="error">{closed ? $translate('Fermée', 'Closed') : $translate(...accessLabels.alert)}</Tag>
        <Button size="sm" variant="secondary" onclick={(event) => onrequest('details', event.currentTarget)}>
          <Eye size={16} aria-hidden="true" />{$translate('Voir', 'View')}
        </Button>
      {/if}
    </div>
  {/if}
</li>
