<script lang="ts">
  import { onMount, type Component, type ComponentProps, type Snippet } from 'svelte';
  import { CircleAlert, Clock, Globe, Lock, RotateCcw, X } from '@lucide/svelte';
  import { Alert, Button, Modal } from '@sentropic/design-system-svelte';
  import { openingNotes, publicAccessCopy as copy, publicReasonLabels, publicRetryNote } from '../../../core/src/public-access-copy.ts';
  import { pageError, pageVisibility, requestCode } from './api.ts';
  import { locale, translate } from './locale.ts';
  import { accessChoice, accessScreen, ownerAccess, type AccessChoice, type AccessRequest, type VisibilityData } from './public-access.ts';

  const Confirmation = Modal as Component<ComponentProps<typeof Modal> & { headingIcon: Snippet }>;
  let { pageId, title, request, onupdate, onclose }: {
    pageId: string;
    title: string;
    request: AccessRequest;
    onupdate: (data: VisibilityData) => void;
    onclose: () => void;
  } = $props();

  type Screen = ReturnType<typeof accessScreen> | 'loading';
  let screen = $state<Screen>('loading');
  let access = $state<VisibilityData>();
  let busy = $state(false);
  let error = $state('');
  const detailsId = $props.id();
  const opening = $derived(screen === 'opening');
  const closing = $derived(screen === 'closing');
  const refused = $derived(screen === 'refused');
  const suspended = $derived(screen === 'suspended');
  const reason = $derived(suspended ? access?.reasons[0] : (access?.pageReasons ?? access?.reasons)?.[0]);
  const closed = $derived(refused && (access?.publicClosed || reason?.code === 'administrator'));
  const canRetry = $derived(refused && !closed && access?.visibility !== 'public');
  const heading = $derived(opening ? $translate(...copy.openTitle) : closing ? $translate('Rendre privée ?', 'Make private?')
    : suspended ? $translate(...copy.suspended) : closed ? $translate('Page fermée', 'Page closed') : refused ? $translate(...copy.refused)
    : screen === 'limit' ? $translate('Limite atteinte', 'Limit reached') : screen === 'loading' ? $translate('Chargement…', 'Loading…')
    : $translate('Accès général', 'General access'));
  const Icon = $derived(opening ? Globe : closing ? Lock : suspended ? Clock : CircleAlert);
  const action = $derived(opening ? $translate(...copy.open) : closing ? $translate(...copy.close)
    : canRetry ? $translate(...copy.retry) : refused && !closed ? $translate(...copy.refresh) : undefined);

  function fail(cause: unknown) {
    error = pageError(cause, $translate('Le changement reste à confirmer.', 'The change is unconfirmed.'), {}, $locale);
  }

  function show(data: VisibilityData, wanted: AccessRequest) {
    access = data;
    screen = accessScreen(wanted, data);
    if (ownerAccess(data)) onupdate(data);
    if (screen === 'unchanged') onclose();
  }

  onMount(() => {
    const controller = new AbortController();
    void pageVisibility(pageId, undefined, controller.signal).then((data) => {
      if (!controller.signal.aborted) show(data, request);
    }, (cause) => {
      if (controller.signal.aborted) return;
      screen = 'unavailable';
      fail(cause);
    });
    return () => controller.abort();
  });

  async function confirm() {
    if (busy || !access) return;
    const to: AccessChoice | undefined = closing ? 'private' : opening || canRetry ? 'neutral' : undefined;
    busy = true;
    error = '';
    try {
      const data = await pageVisibility(pageId, to);
      if (to) {
        onupdate(data);
        onclose();
      } else show(data, 'details');
    } catch (cause) {
      const refreshed = await pageVisibility(pageId).catch(() => undefined);
      if (refreshed && ownerAccess(refreshed)) {
        access = refreshed;
        onupdate(refreshed);
        if ((opening || closing) && accessChoice(refreshed) === to) { onclose(); return; }
        if (to === 'neutral' && refreshed.openEligibility === 'suspended') { screen = 'suspended'; return; }
        if (to === 'neutral' && refreshed.openEligibility === 'limit_exceeded' && refreshed.visibility === 'private') { screen = 'limit'; return; }
        if (requestCode(cause) === 'check_refused') { screen = 'refused'; return; }
      }
      fail(cause);
    } finally {
      busy = false;
    }
  }
</script>

<Confirmation open class="public-access-dialog" role="alertdialog" title={heading} aria-describedby={detailsId}
  dismissible={!busy} onclose={() => { if (!busy) onclose(); }}>
  {#snippet headingIcon()}<Icon size={20} aria-hidden="true" />{/snippet}
  <div class="public-access-details" id={detailsId} aria-busy={busy}>
    {#if opening || closing || refused}<strong>{title}</strong>{/if}
    {#if opening}
      {#each openingNotes as [fr, en]}<p>{$translate(fr, en)}</p>{/each}
      <code class="public-access-value">{access?.publicUrl}</code>
    {:else if closing}
      <p>{$translate('Seules les personnes invitées auront accès.', 'Only invited people will have access.')}</p>
    {:else if suspended || refused}
      {#if reason}
        {@const [fr, en] = publicReasonLabels[reason.detail ?? reason.code]}
        <p>{$translate(fr, en)}</p>
      {/if}
      {#if refused && reason?.path}<code class="public-access-value">{reason.path}{reason.line === undefined ? '' : `:${reason.line}`}</code>{/if}
      {#if suspended && access?.suspension?.retryAfterSeconds != null}
        <p>{publicRetryNote($translate, access.suspension.retryAfterSeconds)}</p>
      {:else if suspended || closed}<p>{$translate(...copy.administrator)}</p>{/if}
      {#if refused && access?.olderVersionVisible}<p>{$translate(...copy.previous)}</p>{/if}
    {:else if screen === 'limit'}
      <p>{access?.maxOpenPages ? $translate(`Vous avez atteint la limite de ${access.maxOpenPages} pages publiques.`, `You’ve reached the limit of ${access.maxOpenPages} public pages.`)
        : $translate('Vous avez atteint la limite de pages publiques.', 'You’ve reached the public page limit.')}</p>
    {:else if screen === 'unavailable' && !error}
      <p>{$translate('État indisponible', 'Status unavailable')}</p>
    {/if}
    {#if error}<Alert tone="error" title={error} />{/if}
  </div>
  {#snippet footer()}
    <Button variant="secondary" data-modal-initial-focus aria-disabled={busy} onclick={() => { if (!busy) onclose(); }}>
      <X size={16} aria-hidden="true" />{opening || closing ? $translate(...copy.cancel) : $translate('Fermer', 'Close')}
    </Button>
    {#if action}
      <Button aria-disabled={busy} onclick={confirm}>
        {#if refused}<RotateCcw size={16} aria-hidden="true" />{:else}<Icon size={16} aria-hidden="true" />{/if}{action}
      </Button>
    {/if}
  {/snippet}
</Confirmation>
