<script lang="ts">
  import { Alert, Badge, IconButton, Modal, OverflowMenu } from '@sentropic/design-system-svelte';
  import { Link2, MessageSquare } from '@lucide/svelte';
  import SharedHeader from '@sentropic/site-header';
  import type { ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, artifactPublication, downloadComments, loginUrl, logout, pageError, pages, siteLogin, type SiteAccount } from './api.ts';
  import { languagePreference, locale, setLocale, translate } from './locale.ts';
  import Reader from './Reader.svelte';
  import Sharing from './Sharing.svelte';
  import Upload from './Upload.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';
  import PublishVersion from './PublishVersion.svelte';

  const reader = document.body.dataset.mode === 'artifact';
  const standalone = !!artifactId && new URLSearchParams(location.search).get('view') === 'page';
  const accountReady = reader && !artifactId ? Promise.resolve(null) : siteLogin.siteAccount();
  let account = $state<SiteAccount | null>(null);
  let gate = $state<ReaderGate>();
  let sharingOpen = $state(false);
  // Reader comments entry point: opening the panel through the header button
  // is the only way to reach threads whose block is off-screen (no pin) and
  // resolved threads after a reload, at every width.
  let commentsOpen = $state(false);
  // Null while the first listing loads: the header neither badges nor names
  // a count in the meantime (never a false zero). 'unavailable' means the
  // listing failed or was never issued, so the header shows the plain name.
  let openCommentCount = $state<number | null | 'unavailable'>(null);
  let versionOpen = $state(false);
  let versionBusy = $state(false);
  let pageActionBusy = $state(false);
  let error = $state('');
  let copyStatus = $state('');
  const page = $derived(gate?.page);
  const managedArtifactId = $derived(gate?.artifactId ?? artifactId);
  // Header comments entry name: the badge glyph stays hidden while the count
  // wording below is the button's accessible name, at every width — including
  // the narrow layout where the visible text label collapses to icon + badge.
  const commentsName = $derived(openCommentCount === null
    ? $translate('Commentaires, chargement', 'Comments, loading')
    : openCommentCount === 'unavailable'
      ? $translate('Commentaires', 'Comments')
      : $translate(
    `Commentaires, ${openCommentCount} ${openCommentCount > 1 ? 'fils ouverts' : 'fil ouvert'}`,
    `Comments, ${openCommentCount} ${openCommentCount === 1 ? 'open thread' : 'open threads'}`));

  void accountReady.then((current) => { account = current; }, () => {});
  $effect(() => { document.documentElement.lang = $locale; });

  async function signOut() {
    error = '';
    try {
      await logout();
    } catch (cause) {
      error = pageError(cause, $translate('Impossible de se déconnecter.', 'Could not sign out.'));
    }
  }

  async function copyPage() {
    copyStatus = '';
    error = '';
    try {
      const page = new URL(location.href);
      page.searchParams.delete('view');
      await navigator.clipboard.writeText(page.href);
      copyStatus = $translate('Lien copié.', 'Link copied.');
    } catch {
      error = $translate('Impossible de copier le lien.', 'The link could not be copied.');
    }
  }

  async function saveComments(format: 'markdown' | 'json') {
    copyStatus = '';
    error = '';
    if (!managedArtifactId || pageActionBusy) return;
    pageActionBusy = true;
    try {
      await downloadComments(managedArtifactId, format);
    } catch (cause) {
      error = pageError(cause, $translate('Impossible de télécharger les commentaires.', 'The comments could not be downloaded.'), {
        denied: $translate('Vous n’avez pas accès aux commentaires de cette page.', 'You do not have access to the comments of this page.'),
        forbidden: $translate('Acceptez d’abord de lire cette page.', 'Agree to read this page first.'),
        export_busy: $translate('D’autres téléchargements sont en cours. Réessayez dans quelques secondes.',
          'Other downloads are running. Try again in a few seconds.'),
        export_timeout: $translate('Le téléchargement a pris trop de temps et a été arrêté. Réessayez plus tard.',
          'The download took too long and was stopped. Try again later.'),
      });
    } finally {
      pageActionBusy = false;
    }
  }

  async function removePage() {
    if (!managedArtifactId || !page?.canDelete || pageActionBusy || !window.confirm($translate(
      `Supprimer « ${page.title} » ?`, `Delete “${page.title}”?`,
    ))) return;
    pageActionBusy = true;
    error = '';
    try {
      if (account?.artifacts) await artifactPublication.remove(managedArtifactId);
      else await pages.artifacts_delete({ artifactId: managedArtifactId, workspaceRef: 'personal' });
      location.assign('/');
    } catch (cause) {
      error = pageError(cause, $translate('Impossible de supprimer la page.', 'The page could not be deleted.'));
      pageActionBusy = false;
    }
  }

  const shareLabel = $derived($translate('Partager', 'Share'));
  const canShareAction = $derived(!!gate?.canShare && !account?.readOnly);
  // Versions is opened from the menu item
  // that unmounts right after selection, so park focus on the trigger first
  // and the Versions dialog returns there on close.
  function openVersionFromMenu() {
    if (typeof document !== 'undefined') {
      document.querySelector<HTMLElement>('.page-tools .st-overflowMenu__trigger')?.focus();
    }
    versionOpen = true;
  }
  const actions = $derived([
    { value: 'copy', label: $translate('Copier le lien', 'Copy link'), onclick: copyPage },
    { value: 'standalone', label: $translate('Ouvrir seule', 'Open on its own'),
      onclick: () => {
        const page = new URL(location.href);
        page.searchParams.set('view', 'page');
        window.open(page.href, '_blank', 'noopener');
      } },
    ...(gate?.commentsEnabled && account?.artifacts ? [
      { value: 'comments-markdown', label: $translate('Télécharger les commentaires (Markdown)', 'Download the comments (Markdown)'),
        disabled: pageActionBusy, onclick: () => saveComments('markdown') },
      { value: 'comments-json', label: $translate('Télécharger les commentaires (JSON)', 'Download the comments (JSON)'),
        disabled: pageActionBusy, onclick: () => saveComments('json') },
    ] : []),
    ...(artifactId && gate?.owner?.isYou && (account?.artifacts || !account?.readOnly) ? [{
      value: 'version', label: account?.artifacts ? $translate('Versions', 'Versions') :
        $translate('Publier une nouvelle version', 'Publish a new version'),
      onclick: openVersionFromMenu,
    }] : []),
    ...(page?.canDelete && !account?.readOnly ? [{
      value: 'delete', label: $translate('Supprimer', 'Delete'), danger: true,
      disabled: pageActionBusy, onclick: removePage,
    }] : []),
  ]);
</script>

{#snippet services()}
  {#if gate?.commentsEnabled}
    <IconButton variant="secondary" class="comments-button" aria-label={commentsName}
      title={$translate('Commentaires', 'Comments')} aria-expanded={commentsOpen} onclick={() => { commentsOpen = true; }}>
      <MessageSquare size={16} strokeWidth={2.1} aria-hidden="true" />
      {#if typeof openCommentCount === 'number' && openCommentCount > 0}
        <Badge size="sm" tone="info" aria-hidden="true">{openCommentCount}</Badge>
      {/if}
    </IconButton>
  {/if}
  {#if canShareAction}
    <IconButton variant="secondary" class="share-button" aria-label={shareLabel}
      title={shareLabel} aria-haspopup="dialog" onclick={() => { sharingOpen = true; }}>
      <Link2 size={16} strokeWidth={2.1} aria-hidden="true" />
    </IconButton>
  {/if}
{/snippet}

<div class="app-surface" class:reader-surface={reader}>
  {#if !standalone}
    <div class="page-chrome">
      <SharedHeader product="Pages" logoSrc="/SENT-logo-squared.svg"
        accountName={account ? account.displayName || account.email : undefined}
        locale={$locale} languagePreference={$languagePreference} onLocaleChange={setLocale}
        onSignIn={() => location.assign(loginUrl())} onSignOut={signOut}
        onShare={reader && canShareAction ? () => { sharingOpen = true; } : undefined}
        services={reader && (gate?.commentsEnabled || canShareAction) ? services : undefined} />
      {#if page}
        <div class="page-tools">
          <span class="page-title" title={page.title}>{page.title}</span>
          <OverflowMenu items={actions} dense triggerLabel={$translate('Actions de la page', 'Page actions')} />
        </div>
      {/if}
    </div>
  {/if}

  {#if error || copyStatus}
    <div class="header-feedback">
      {#if error}<Alert tone="error" title={error} />{:else}<Alert tone="success" title={copyStatus} />{/if}
    </div>
  {/if}

  {#if reader}<Reader bind:gate bind:panelOpen={commentsOpen} bind:openThreadCount={openCommentCount} {accountReady} onLegacyAccount={(current) => { account = current; }} />{:else}<Upload {accountReady} />{/if}

  {#if sharingOpen && managedArtifactId && page && gate?.owner}
    <Sharing pageId={managedArtifactId} title={page.title} author={page.author} owner={gate.owner}
      moderation={!!account?.artifacts && !gate.owner.isYou} onclose={() => { sharingOpen = false; }} />
  {/if}
  {#if versionOpen && managedArtifactId && page && gate?.owner?.isYou && account?.artifacts}
    <ArtifactPublication pageId={managedArtifactId} pageTitle={page.title} readOnly={account.readOnly}
      browserUpload={account.browserUpload} onclose={() => { versionOpen = false; }}
      onpublished={() => location.assign('/p/' + managedArtifactId)} />
  {:else if versionOpen && managedArtifactId && page && gate?.owner?.isYou && !account?.readOnly}
    <Modal open title={$translate('Publier une nouvelle version', 'Publish a new version')}
      closeLabel={$translate('Fermer', 'Close')} dismissible={!versionBusy} onclose={() => { if (!versionBusy) versionOpen = false; }}>
      <PublishVersion pageId={managedArtifactId} pageTitle={page.title} bind:busy={versionBusy} onpublished={() => location.reload()} />
    </Modal>
  {/if}
</div>
