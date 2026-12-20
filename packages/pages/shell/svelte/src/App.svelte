<script lang="ts">
  import { Alert, AppChrome, Badge, Button, Icon, IdentityMenu, Modal, OverflowMenu, ThemeProvider } from '@sentropic/design-system-svelte';
  import { entropicTheme } from '@sentropic/design-system-themes';
  import type { ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, artifactPublication, loginUrl, logout, pageError, pages, siteLogin, type SiteAccount } from './api.ts';
  import { locale, setLocale, translate } from './locale.ts';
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
  // Narrow header (52rem and below): the standalone Share control costs the
  // title column its readable width, so Share moves into the existing header
  // overflow menu while the icon-only trigger stays on the bar.
  let narrowHeader = $state(false);
  $effect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 52rem)');
    const update = () => { narrowHeader = query.matches; };
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  });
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
  const nav = $derived(page ? [{ label: page.title, href: location.pathname, active: true }] : []);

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
  // The overflow menu unmounts under the focused item on select, so a dialog
  // opened from the menu would return focus to the document body on close.
  // Park focus on the overflow trigger first (the menu is still mounted: it
  // closes after this handler) so the share dialog returns there instead.
  function openSharingFromMenu() {
    if (typeof document !== 'undefined') {
      document.querySelector<HTMLElement>('.pages-chrome .st-overflowMenu__trigger')?.focus();
    }
    sharingOpen = true;
  }
  // Same capture as the share dialog: Versions is opened from the menu item
  // that unmounts right after selection, so park focus on the trigger first
  // and the Versions dialog returns there on close.
  function openVersionFromMenu() {
    if (typeof document !== 'undefined') {
      document.querySelector<HTMLElement>('.pages-chrome .st-overflowMenu__trigger')?.focus();
    }
    versionOpen = true;
  }
  const actions = $derived([
    // Below 52rem the standalone Share button is gone, so the same action
    // lives as a DS menu item in the existing header overflow menu.
    ...(canShareAction && narrowHeader ? [{ value: 'share', label: shareLabel, onclick: openSharingFromMenu }] : []),
    { value: 'copy', label: $translate('Copier le lien', 'Copy link'), onclick: copyPage },
    { value: 'standalone', label: $translate('Ouvrir seule', 'Open on its own'),
      onclick: () => {
        const page = new URL(location.href);
        page.searchParams.set('view', 'page');
        window.open(page.href, '_blank', 'noopener');
      } },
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

<ThemeProvider theme={entropicTheme}>
  {#snippet children()}
    <div class="app-surface" class:reader-surface={reader}>
      {#if !standalone}
        <AppChrome
          class="pages-chrome"
          brandName="Sentropic"
          productName="Pages"
          logoSrc="/SENT-logo-squared.svg"
          {nav}
          navAlign="center"
          locale={$locale}
          onLocaleChange={setLocale}
          localeLabel={$translate('Langue', 'Language')}
        >
          {#snippet identity()}
            <IdentityMenu
              isAuthenticated={!!account}
              user={account ?? undefined}
              compact
              onLogout={signOut}
              onLogin={() => location.assign(loginUrl())}
              loginLabel={$translate('Se connecter', 'Sign in')}
              logoutLabel={$translate('Se déconnecter', 'Sign out')}
            />
          {/snippet}
          {#snippet extraSelectors()}
            {#if reader && gate?.commentsEnabled}
              <Button variant="secondary" size="sm" class="comments-button" aria-label={commentsName} aria-expanded={commentsOpen} onclick={() => { commentsOpen = true; }}>
                <Icon name="comment" /><span class="comments-label">{$translate('Commentaires', 'Comments')}</span>
                {#if openCommentCount !== null && openCommentCount !== 'unavailable' && openCommentCount > 0}
                  <Badge size="sm" tone="info" aria-hidden="true">{openCommentCount}</Badge>
                {/if}
              </Button>
            {/if}
            {#if page}
              {#if canShareAction && !narrowHeader}
                <Button variant="secondary" size="sm" icon="link" class="share-button" aria-haspopup="dialog" onclick={() => { sharingOpen = true; }}>
                  {shareLabel}
                </Button>
              {/if}
              <OverflowMenu items={actions} dense triggerLabel={$translate('Actions de la page', 'Page actions')} />
            {/if}
          {/snippet}
        </AppChrome>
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
  {/snippet}
</ThemeProvider>
