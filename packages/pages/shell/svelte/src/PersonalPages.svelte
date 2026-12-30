<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { Alert, Button, EmptyState, Input, Link, Modal, Tabs } from '@sentropic/design-system-svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { artifactPublication, pageError, pages, sitePages, type SiteAccount } from './api.ts';
  import { locale, translate } from './locale.ts';
  import PageUploadFile, { uploadFileError } from './PageUploadFile.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';
  import CompactPageRow from './CompactPageRow.svelte';
  import PublishVersion from './PublishVersion.svelte';
  import PublicAccessDialog from './PublicAccessDialog.svelte';
  import Sharing from './Sharing.svelte';
  import type { AccessChoice, VisibilityData } from './public-access.ts';

  let { account }: { account: SiteAccount } = $props();
  const workspaceRef = 'personal';
  const phone = new MediaQuery('(width < 600px)');
  let entries = $state<PageSummary[] | undefined>();
  let adminView = $state(false);
  let title = $state('');
  let files = $state<File[]>([]);
  let publishedUrl = $state('');
  let busy = $state(false);
  let uploadError = $state('');
  let listError = $state('');
  let announcement = $state('');
  let versionPage = $state<PageSummary>();
  let versionBusy = $state(false);
  let moderationPage = $state<PageSummary>();
  let visibilityRequest = $state<{ entry: PageSummary; choice: AccessChoice }>();
  let deleting = $state<PageSummary>();
  let deleteError = $state('');
  let publishing = $state(false);
  let creatingArtifact = $state(false);
  let dialogReturnFocus: HTMLElement | null = null;
  let workspace = $state<HTMLElement>();
  const tabsId = $props.id();
  let publicationKey = '';
  const file = $derived(files[0]);
  const fileError = $derived(uploadFileError(file));
  const mine = $derived($translate('Mes pages', 'My pages'));
  const all = $derived($translate('Toutes les pages', 'All pages'));
  const publishLabel = $derived($translate('Publier', 'Publish'));
  const publicationTitle = $derived($translate('Publier une page', 'Publish a page'));
  const cancel = $derived($translate('Annuler', 'Cancel'));
  const close = $derived($translate('Fermer', 'Close'));
  const canPublish = $derived(account.approved && !account.readOnly);
  const modalOpen = $derived(publishing || creatingArtifact || !!versionPage || !!moderationPage || !!deleting || !!visibilityRequest);
  const primary = $derived.by(() => {
    if (adminView) return account.artifacts && !account.readOnly ? 'access' : undefined;
    if (!account.approved || (!account.artifacts && account.readOnly)) return undefined;
    return account.artifacts ? 'versions' : 'new';
  });

  $effect(() => {
    publicationKey = title && file ? crypto.randomUUID() : '';
  });

  async function restoreDialogFocus(preferred = dialogReturnFocus) {
    dialogReturnFocus = null;
    await tick();
    const connected = preferred?.isConnected ? preferred : null;
    const focused = connected?.getClientRects().length ? connected
      : connected?.closest('.page-row')?.querySelector<HTMLElement>('button[aria-expanded]')
        ?? workspace?.querySelector<HTMLElement>('.pages-publish, [aria-selected="true"], #pages-heading[tabindex]');
    focused?.focus({ preventScroll: true });
    return focused;
  }

  function openPrimary(entry: PageSummary, opener: HTMLElement) {
    dialogReturnFocus = opener;
    if (adminView) moderationPage = entry;
    else versionPage = entry;
  }

  function openVisibility(entry: PageSummary, choice: AccessChoice, opener: HTMLElement) {
    dialogReturnFocus = opener;
    visibilityRequest = { entry, choice };
  }

  function updateVisibility({ visibility, publicState, olderVersionVisible, publicClosed }: VisibilityData) {
    const id = visibilityRequest?.entry.id;
    entries = entries?.map((entry) => entry.id === id ? { ...entry, visibility, publicState, olderVersionVisible, publicClosed } : entry);
  }

  function closeVisibility() {
    visibilityRequest = undefined;
    void restoreDialogFocus();
  }

  async function closeVersions(refresh = false, url?: string) {
    versionPage = undefined;
    if (url) publishedUrl = url;
    if (!refresh) {
      await restoreDialogFocus();
      return;
    }
    const opener = dialogReturnFocus;
    const loading = loadList(adminView);
    const listFocus = await restoreDialogFocus(null);
    await loading;
    await tick();
    if (document.activeElement === listFocus || document.activeElement === document.body) await restoreDialogFocus(opener);
  }

  function closeSeparateFiles() {
    creatingArtifact = false;
    publishing = true;
    requestAnimationFrame(() => {
      workspace?.parentElement?.querySelector<HTMLElement>('.publish-separate')?.focus({ preventScroll: true });
    });
  }

  async function loadList(allPages: boolean, fresh?: PageSummary) {
    busy = true;
    listError = '';
    try {
      const rows = allPages ? await sitePages.all() :
        account.artifacts ? await sitePages.owned() : await pages.artifacts_list({ workspaceRef });
      const listed = fresh && rows.find(({ id }) => id === fresh.id);
      entries = fresh ? [listed?.lastPublishedAt ? listed : fresh, ...rows.filter(({ id }) => id !== fresh.id)] : rows;
    } catch (cause) {
      listError = pageError(cause, $translate('Impossible de charger les pages.', 'Could not load pages.'), {}, $locale);
    } finally {
      busy = false;
    }
  }

  onMount(() => { void loadList(false); });

  function showList(allPages: boolean) {
    if (busy) return;
    if (allPages !== adminView) {
      adminView = allPages;
      entries = undefined;
      announcement = '';
    }
    void loadList(allPages);
  }

  $effect(() => {
    // Tabs 0.75.1 provides tab roles and selection, with no panel association.
    const panel = workspace?.querySelector('[role="tabpanel"]');
    const tabs = workspace?.querySelectorAll<HTMLElement>('[role="tab"]');
    if (!panel || !tabs) return;
    const active = adminView ? 1 : 0;
    panel.id = tabsId + '-panel';
    tabs.forEach((tab, index) => {
      tab.id = tabsId + '-tab-' + index;
      tab.tabIndex = index === active ? 0 : -1;
      tab.setAttribute('aria-controls', panel.id);
    });
    panel.setAttribute('aria-labelledby', tabs[active].id);
  });

  function navigateTabs(event: KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'tab') return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = workspace?.querySelectorAll<HTMLElement>('[role="tab"]');
    if (!tabs) return;
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs[Number(event.target === tabs[0])];
    next?.focus();
    next?.click();
  }

  async function announce(message: string) {
    announcement = '';
    await tick();
    announcement = message;
  }

  function closePublishing() {
    if (busy) return;
    publishing = false;
    uploadError = '';
    void restoreDialogFocus();
  }

  function finishPublishing(url: string, fresh?: PageSummary) {
    publishedUrl = url;
    publishing = false;
    creatingArtifact = false;
    title = '';
    files = [];
    if (fresh) entries = [fresh, ...(entries?.filter(({ id }) => id !== fresh.id) ?? [])];
    void restoreDialogFocus();
    void loadList(adminView, fresh);
  }

  async function publish(event: SubmitEvent) {
    event.preventDefault();
    const pageTitle = title.trim();
    if (busy || !file || fileError || !pageTitle) return;
    busy = true;
    uploadError = '';
    try {
      const { artifactId, url } = await sitePages.publish(pageTitle, file, publicationKey || crypto.randomUUID(), undefined, $locale);
      const now = new Date().toISOString();
      finishPublishing(url, { id: artifactId, title: pageTitle, createdAt: now, lastPublishedAt: now });
    } catch (cause) {
      uploadError = cause instanceof Error ? cause.message : $translate('Impossible de publier la page.', 'Could not publish the page.');
      busy = false;
      await tick();
      event.submitter?.focus({ preventScroll: true });
    }
  }

  function openDelete(entry: PageSummary, opener: HTMLElement) {
    dialogReturnFocus = opener;
    deleteError = '';
    deleting = entry;
  }

  function closeDelete() {
    if (busy) return;
    deleting = undefined;
    void restoreDialogFocus();
  }

  async function remove(entry: PageSummary, retry: HTMLButtonElement) {
    if (busy) return;
    busy = true;
    deleteError = '';
    let next: HTMLElement | null = null;
    try {
      if (adminView) await sitePages.delete(entry.id);
      else if (account.artifacts) await artifactPublication.remove(entry.id);
      else await pages.artifacts_delete({ artifactId: entry.id, workspaceRef });
      const index = entries?.findIndex(({ id }) => id === entry.id) ?? -1;
      const neighbor = entries?.[index + 1] ?? entries?.[index - 1];
      const row = [...(workspace?.querySelectorAll<HTMLElement>('[data-page-id]') ?? [])].find((row) => row.dataset.pageId === neighbor?.id);
      next = row?.querySelector<HTMLElement>('a, button[aria-expanded]') ?? null;
      entries = entries?.filter(({ id }) => id !== entry.id);
      if (publishedUrl && new URL(publishedUrl, location.origin).pathname === '/p/' + entry.id) publishedUrl = '';
      deleting = undefined;
      void announce($translate('Page supprimée', 'Page deleted'));
    } catch (cause) {
      deleteError = pageError(cause, $translate('Impossible de supprimer la page.', 'Could not delete the page.'), {}, $locale);
    } finally {
      busy = false;
    }
    if (!deleting) void restoreDialogFocus(next);
    else {
      await tick();
      retry.focus({ preventScroll: true });
    }
  }

  // Modal 0.75.1 always focuses its close button and always uses role="dialog".
  // This confirmation starts on the safe action and announces the page title.
  function focusCancel(node: HTMLElement) {
    const modal = node.closest('.st-modal');
    modal?.setAttribute('role', 'alertdialog');
    modal?.querySelector<HTMLButtonElement>('.st-modal__close')?.setAttribute('disabled', '');
    void tick().then(() => node.querySelector('button')?.focus());
  }
</script>

{#snippet pageList()}
  {#if account.readOnly}
    <Alert title={$translate('Pages est en lecture seule.', 'Pages is read-only.')} />
  {:else if !account.approved}
    <Alert title={$translate('Vérifiez votre adresse e-mail pour publier une page.', 'Verify your email address to publish a page.')} />
  {/if}
  {#if publishedUrl}
    <Alert tone="success" title={$translate('Page publiée.', 'Page published.')}>
      <Link href={publishedUrl}>{$translate('Ouvrir la page', 'Open page')}</Link>
    </Alert>
  {/if}
  {#if listError}
    <Alert tone="error" title={listError}>
      {#snippet actions()}<Button size="sm" variant="secondary" onclick={() => showList(adminView)} disabled={busy}>{$translate('Réessayer', 'Retry')}</Button>{/snippet}
    </Alert>
  {/if}
  {#if entries}
    {#if entries.length}
      <ul class="page-list" role="list">
        {#each entries as entry (entry.id)}
          <CompactPageRow {entry} {primary} {busy} phone={phone.current} canDelete={!account.readOnly}
            onprimary={(opener) => openPrimary(entry, opener)} onremove={(opener) => openDelete(entry, opener)}
            onvisibility={account.artifacts && canPublish && (!adminView || entry.isOwner) ? (choice, opener) => openVisibility(entry, choice, opener) : undefined}
            oncopy={announce} />
        {/each}
      </ul>
    {:else}
      <EmptyState class="pages-empty" title={$translate('Aucune page', 'No pages')} />
    {/if}
  {/if}
{/snippet}

<main class="workspace" class:can-publish={canPublish} bind:this={workspace} inert={modalOpen}>
  {#if canPublish}
    <Button class="pages-publish" aria-haspopup="dialog" aria-disabled={busy} onclick={(event) => {
      if (busy) return;
      dialogReturnFocus = event.currentTarget;
      publishing = true;
    }}>{publishLabel}</Button>
  {/if}
  {#if account.admin}
    <h1 id="pages-heading" class="pages-sr-only">Pages</h1>
    <Tabs class="pages-tabs" controlled activeValue={adminView ? 'all' : 'mine'}
      label={$translate('Liste des pages', 'Page lists')} onkeydown={navigateTabs}
      items={[
        { value: 'mine', label: mine, content: pageList, disabled: busy && adminView },
        { value: 'all', label: all, content: pageList, disabled: busy && !adminView },
      ]}
      onchange={(value) => { if (adminView !== (value === 'all')) showList(value === 'all'); }} />
  {:else}
    <h1 id="pages-heading" tabindex="-1">{mine}</h1>
    {@render pageList()}
  {/if}
  <div class="pages-sr-only" role="status">{announcement}</div>
</main>

{#if visibilityRequest}
  <PublicAccessDialog pageId={visibilityRequest.entry.id} title={visibilityRequest.entry.title} request={visibilityRequest.choice}
    onupdate={updateVisibility} onclose={closeVisibility} />
{/if}

{#if publishing}
  <Modal open class="pages-modal" title={publicationTitle} closeLabel={close} dismissible={!busy} onclose={closePublishing}>
    <form id="publish-form" class="field-stack" onsubmit={publish}>
      <Input label={$translate('Titre', 'Title')} bind:value={title} maxlength={account.artifacts ? 160 : 200} required disabled={busy} />
      <PageUploadFile bind:files {busy} />
    </form>
    {#if account.artifacts && account.browserUpload}
      <Button class="publish-separate" variant="secondary" onclick={() => {
        uploadError = '';
        publishing = false;
        creatingArtifact = true;
      }} disabled={busy}>{$translate('Envoyer des fichiers séparés', 'Upload individual files')}</Button>
    {/if}
    {#if uploadError}<Alert tone="error" title={uploadError} />{/if}
    {#snippet footer()}
      <Button variant="secondary" onclick={closePublishing} disabled={busy}>{cancel}</Button>
      <Button type="submit" form="publish-form" disabled={busy || !title.trim() || !file || !!fileError}>{publishLabel}</Button>
    {/snippet}
  </Modal>
{/if}

{#if deleting}
  {@const entry = deleting}
  <Modal open class="pages-modal pages-confirm" title={$translate('Supprimer cette page ?', 'Delete this page?')}
    closeLabel={close} aria-describedby="pages-delete-title" dismissible={!busy} onclose={closeDelete}>
    <p id="pages-delete-title">{entry.title}</p>
    {#if deleteError}<Alert tone="error" title={deleteError} />{/if}
    {#snippet footer()}
      <div use:focusCancel><Button variant="secondary" onclick={closeDelete} disabled={busy}>{cancel}</Button></div>
      <Button variant="danger" onclick={(event) => remove(entry, event.currentTarget)} disabled={busy}>{$translate('Supprimer', 'Delete')}</Button>
    {/snippet}
  </Modal>
{/if}

{#if account.artifacts && (versionPage || creatingArtifact)}
  <ArtifactPublication pageId={versionPage?.id} pageTitle={versionPage?.title} readOnly={account.readOnly} browserUpload={account.browserUpload}
    onclose={() => { if (creatingArtifact) closeSeparateFiles(); else void closeVersions(); }}
    onpublished={(url, fresh) => {
      if (creatingArtifact && url) finishPublishing(url, fresh);
      else void closeVersions(true, url);
    }} />
{:else if versionPage && !account.readOnly}
  <Modal open class="pages-modal" title={$translate('Publier une nouvelle version', 'Publish a new version')}
    closeLabel={close} dismissible={!versionBusy} onclose={() => { if (!versionBusy) void closeVersions(); }}>
    <PublishVersion pageId={versionPage.id} pageTitle={versionPage.title} bind:busy={versionBusy}
      onpublished={() => {
        versionBusy = false;
        void announce($translate('Nouvelle version publiée.', 'New version published.'));
        void closeVersions(true);
      }} />
  </Modal>
{/if}
{#if moderationPage}
  <Sharing pageId={moderationPage.id} title={moderationPage.title} moderation
    onclose={() => { moderationPage = undefined; void restoreDialogFocus(); }} />
{/if}
