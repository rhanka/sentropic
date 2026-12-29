<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Alert, Button, Card, Input, Link, Modal } from '@sentropic/design-system-svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { artifactPublication, pageError, pages, sitePages, type SiteAccount } from './api.ts';
  import { locale, translate } from './locale.ts';
  import PageUploadFile, { uploadFileError } from './PageUploadFile.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';
  import PublishVersion from './PublishVersion.svelte';
  import Sharing from './Sharing.svelte';

  let { account }: { account: SiteAccount } = $props();
  const workspaceRef = 'personal';
  let entries = $state<PageSummary[] | undefined>();
  let adminView = $state(false);
  let title = $state('');
  let files = $state<File[]>([]);
  let publishedUrl = $state('');
  let busy = $state(false);
  let uploadError = $state('');
  let listError = $state('');
  let copyStatus = $state('');
  let versionPage = $state<PageSummary>();
  let versionBusy = $state(false);
  let moderationPage = $state<PageSummary>();
  let creatingArtifact = $state(false);
  // Focus return for the home dialogs (Versions, publish, manage access):
  // the opening card control stays mounted under the dialog, so re-focus it
  // on close when it still exists instead of leaving focus on the body.
  let dialogReturnFocus: HTMLElement | null = null;

  function captureDialogFocus() {
    dialogReturnFocus = typeof document === 'undefined' ? null :
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }

  async function restoreDialogFocus() {
    await tick();
    if (dialogReturnFocus?.isConnected) dialogReturnFocus.focus();
    dialogReturnFocus = null;
  }

  function openVersions(entry: PageSummary) {
    captureDialogFocus();
    versionPage = entry;
  }

  function closeVersions() {
    versionPage = undefined;
    creatingArtifact = false;
    void restoreDialogFocus();
  }

  function openUploadFiles() {
    captureDialogFocus();
    creatingArtifact = true;
  }

  function openModeration(entry: PageSummary) {
    captureDialogFocus();
    moderationPage = entry;
  }

  function closeModeration() {
    moderationPage = undefined;
    void restoreDialogFocus();
  }
  let publicationKey = '';
  const dateFormat = $derived(new Intl.DateTimeFormat($locale, { dateStyle: 'medium' }));
  const dateTimeFormat = $derived(new Intl.DateTimeFormat($locale, { dateStyle: 'medium', timeStyle: 'short' }));
  const file = $derived(files[0]);
  const fileError = $derived(uploadFileError(file));
  $effect(() => {
    publicationKey = title && file ? crypto.randomUUID() : '';
  });

  async function loadList(all: boolean) {
    busy = true;
    listError = '';
    try {
      entries = all ? await sitePages.all() :
        account.artifacts ? await sitePages.owned() : await pages.artifacts_list({ workspaceRef });
    } catch (cause) {
      listError = pageError(cause, 'Impossible de charger les pages.');
    } finally {
      busy = false;
    }
  }

  onMount(() => { void loadList(false); });

  function showList(all: boolean) {
    if (all !== adminView) {
      adminView = all;
      entries = undefined;
      copyStatus = '';
    }
    void loadList(all);
  }

  async function publish(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !file || fileError || !title.trim()) return;
    busy = true;
    uploadError = '';
    publishedUrl = '';
    try {
      const result = await sitePages.publish(title.trim(), file, publicationKey || crypto.randomUUID());
      publishedUrl = result.url;
      title = '';
      files = [];
      await loadList(adminView);
    } catch (cause) {
      uploadError = cause instanceof Error ? cause.message : 'Impossible de publier la page.';
    } finally {
      busy = false;
    }
  }

  async function copy(entry: PageSummary) {
    try {
      await navigator.clipboard.writeText(new URL(`/p/${entry.id}`, location.origin).href);
      copyStatus = `Lien copié pour « ${entry.title} ».`;
    } catch {
      copyStatus = 'Impossible de copier le lien. Ouvrez la page pour copier son adresse.';
    }
  }

  async function remove(entry: PageSummary) {
    if (busy || !window.confirm(`Supprimer « ${entry.title} » ?`)) return;
    busy = true;
    listError = '';
    copyStatus = '';
    try {
      if (adminView) await sitePages.delete(entry.id);
      else if (account.artifacts) await artifactPublication.remove(entry.id);
      else await pages.artifacts_delete({ artifactId: entry.id, workspaceRef });
      entries = entries?.filter(({ id }) => id !== entry.id);
      if (publishedUrl && new URL(publishedUrl).pathname === `/p/${entry.id}`) publishedUrl = '';
    } catch (cause) {
      listError = pageError(cause, 'Impossible de supprimer la page.');
    } finally {
      busy = false;
    }
  }
</script>

<main class="workspace">
  <header class="workspace-header">
    <h1 id="pages-heading">{adminView ? $translate('Toutes les pages', 'All pages') : $translate('Mes pages', 'My pages')}</h1>
  </header>
  {#if account.readOnly}
    <Alert title={$translate('Pages est en lecture seule.', 'Pages is read-only.')} />
  {:else if account.approved}
    <Card class="panel" aria-label={$translate('Publication', 'Publishing')}>
      <form class="field-stack" onsubmit={publish}>
        <Input label={$translate('Titre', 'Title')} bind:value={title} maxlength={account.artifacts ? 160 : 200} required disabled={busy} />
        <PageUploadFile bind:files {busy} />
        <Button type="submit" disabled={busy || !file || !!fileError}>{$translate('Publier une page', 'Publish a page')}</Button>
      </form>
      {#if account.browserUpload}
        <Button variant="secondary" onclick={openUploadFiles} disabled={busy}>
          {$translate('Envoyer des fichiers séparés', 'Upload individual files')}
        </Button>
      {/if}
      {#if uploadError}<Alert tone="error" title={uploadError} />{/if}
      {#if publishedUrl}
        <Alert tone="success" title={$translate('Page publiée.', 'Page published.')}><Link href={publishedUrl}>{$translate('Ouvrir la page', 'Open page')}</Link></Alert>
      {/if}
    </Card>
  {:else}
    <Alert title={$translate('Vérifiez votre adresse e-mail pour publier une page.', 'Verify your email address to publish a page.')} />
  {/if}
  <section class="workspace-pages" aria-labelledby="pages-heading">
    {#if account.admin}
      <nav class="page-actions" aria-label={$translate('Liste des pages', 'Page lists')}>
        <Button size="sm" variant={!adminView ? 'primary' : 'secondary'} onclick={() => showList(false)} aria-pressed={!adminView} disabled={busy}>{$translate('Mes pages', 'My pages')}</Button>
        <Button size="sm" variant={adminView ? 'primary' : 'secondary'} onclick={() => showList(true)} aria-pressed={adminView} disabled={busy}>{$translate('Toutes les pages', 'All pages')}</Button>
      </nav>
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
            {@const unpublished = account.artifacts && !entry.lastPublishedAt}
            <li>
              <Card class="page-card">
                <h2>
                  {#if !unpublished}
                    <Link href={'/p/' + entry.id}>{entry.title}</Link>
                  {:else}
                    {entry.title}
                  {/if}
                </h2>
                <p class="field-hint">
                  {#if entry.lastPublishedAt}
                    {$translate('Dernière version publiée le', 'Last version published on')}
                    <time datetime={entry.lastPublishedAt}>{dateTimeFormat.format(Date.parse(entry.lastPublishedAt))}</time>
                    <span class="page-created">· {$translate('page créée le', 'page created on')}
                      <time datetime={entry.createdAt}>{dateFormat.format(Date.parse(entry.createdAt))}</time></span>
                  {:else}
                    {$translate('Page créée le', 'Page created on')}
                    <time datetime={entry.createdAt}>{dateFormat.format(Date.parse(entry.createdAt))}</time>
                    {#if unpublished}<span>· {$translate('Pas encore publiée', 'Not published yet')}</span>{/if}
                  {/if}
                </p>
                <div class="page-actions">
                  {#if !unpublished}
                    <Button size="sm" variant="secondary" onclick={() => copy(entry)}>{$translate('Copier le lien', 'Copy link')}</Button>
                  {/if}
                  {#if !adminView && (account.artifacts || !account.readOnly)}
                    <Button size="sm" variant="secondary" onclick={() => openVersions(entry)}
                      aria-haspopup="dialog" disabled={busy || !account.approved}>
                      {account.artifacts ? $translate('Versions', 'Versions') :
                        $translate('Publier une nouvelle version', 'Publish a new version')}
                    </Button>
                  {/if}
                  {#if adminView && account.artifacts && !account.readOnly}
                    <Button size="sm" variant="secondary" onclick={() => openModeration(entry)}
                      aria-haspopup="dialog" disabled={busy}>{$translate('Gérer les accès', 'Manage access')}</Button>
                  {/if}
                  {#if !account.readOnly}
                    <Button size="sm" variant="danger" onclick={() => remove(entry)} disabled={busy}>{$translate('Supprimer', 'Delete')}</Button>
                  {/if}
                </div>
              </Card>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty-state">{$translate('Aucune page publiée.', 'No published pages.')}</p>
      {/if}
    {/if}
    {#if copyStatus}<Alert title={copyStatus} />{/if}
  </section>
</main>

{#if account.artifacts && (versionPage || creatingArtifact)}
  <ArtifactPublication pageId={versionPage?.id} pageTitle={versionPage?.title} readOnly={account.readOnly} browserUpload={account.browserUpload}
    onclose={closeVersions}
    onpublished={(url) => {
      if (url) publishedUrl = url;
      versionPage = undefined;
      creatingArtifact = false;
      void loadList(adminView);
      void restoreDialogFocus();
    }} />
{:else if versionPage && !account.readOnly}
  <Modal open title={$translate('Publier une nouvelle version', 'Publish a new version')}
    closeLabel={$translate('Fermer', 'Close')} dismissible={!versionBusy} onclose={() => { if (!versionBusy) closeVersions(); }}>
    <PublishVersion pageId={versionPage.id} pageTitle={versionPage.title} bind:busy={versionBusy}
      onpublished={() => {
        versionPage = undefined;
        versionBusy = false;
        copyStatus = $translate('Nouvelle version publiée.', 'New version published.');
        void loadList(adminView);
        void restoreDialogFocus();
      }} />
  </Modal>
{/if}
{#if moderationPage}
  <Sharing pageId={moderationPage.id} title={moderationPage.title} moderation onclose={closeModeration} />
{/if}
