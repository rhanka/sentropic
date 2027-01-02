<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Alert, Button, Modal } from '@sentropic/design-system-svelte';
  import { Copy, Download, Ellipsis, ExternalLink, History, Link2, MessageSquare, Pin, PinOff, Trash2 } from '@lucide/svelte';
  import SharedHeader, { type HeaderService } from '@sentropic/site-header';
  import { clearPendingSignOut, openKeptStore, readPendingSignOut, recordPendingSignOut, shouldFinishSignOut } from '@sentropic/site-header/kept';
  import type { ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, artifactPublication, downloadComments, loginUrl, pageError, pages, requestLogout, requestStatus, siteLogin, type SiteAccount } from './api.ts';
  import { createCommentOutbox, type OutboxRecord, type OutboxSnapshot } from './outbox.ts';
  import { languagePreference, locale, setLocale, translate } from './locale.ts';
  import Reader from './Reader.svelte';
  import ConfirmationDialog from './ConfirmationDialog.svelte';
  import Sharing from './Sharing.svelte';
  import Upload from './Upload.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';
  import PublishVersion from './PublishVersion.svelte';
  import FoldingHeader, { type PeekMode } from './FoldingHeader.svelte';
  import { headerPreference } from './reader-header.ts';
  import type { PeekRequest } from '../../../core/src/header-contract.ts';

  const reader = document.body.dataset.mode === 'artifact';
  const standalone = reader && new URLSearchParams(location.search).get('view') === 'page';
  const preference = reader && !standalone ? headerPreference(document.body.dataset.headerKey) : undefined;
  const shortcut = /Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? 'Option+H' : 'Alt+H';
  let storedPinned = $state(preference?.pinned ?? true);
  let detachedForVisit = $state(false);
  let shown = $state<PeekMode | null>(null);
  let tipSeen = $state(preference?.tipSeen ?? true);
  let headerRequired = $state(false);
  let folding = $state<ReturnType<typeof FoldingHeader>>();
  let gate = $state<ReaderGate>();
  const pinned = $derived(headerRequired || (!detachedForVisit && storedPinned));
  const headerHidden = $derived(standalone || (!pinned && !shown));
  const canFold = $derived(!!gate && !gate.consentRequired && !headerRequired);
  const kept = openKeptStore();
  let outboxState = $state<OutboxSnapshot>({ items: [], hidden: false, sessionEnded: false });
  let offlineSignedOut = $state(false);
  let eraseFailed = $state(false);
  let starting = $state(true);
  let signOutConfirm = $state(false);
  let signOutBusy = $state(false);
  let signOutOpener: HTMLElement | null = null;
  const visibleOutbox = $derived(outboxState.hidden ? [] : outboxState.items);
  const waitingComments = $derived(visibleOutbox.filter((item) => item.status === 'waiting'));
  const outbox = createCommentOutbox({
    kept,
    onChange: (next) => { outboxState = next; },
    readerId: (record) => readerView?.outboxReaderId(record),
    onSent: (record, receipt) => { readerView?.showSentComment(record, receipt); },
    onPersonMismatch: () => { void resyncAccount(); },
  });

  async function eraseKept() {
    outbox.clearLocal();
    eraseFailed = !await kept.erase() && !await kept.erase();
  }

  async function startAccount() {
    if (kept.needsErase()) await eraseKept();
    starting = false;
    return reader && !artifactId ? null : resolveAccount();
  }

  async function resolveAccount(): Promise<SiteAccount | null> {
    const pending = readPendingSignOut();
    const current = await siteLogin.siteAccount();
    if (!pending) return current;
    if (!shouldFinishSignOut(pending, current)) { clearPendingSignOut(); return current; }
    if (!eraseFailed) await eraseKept();
    try {
      const url = await requestLogout();
      clearPendingSignOut();
      location.assign(url);
      return null;
    } catch (cause) {
      if (requestStatus(cause) === 401) { clearPendingSignOut(); return null; }
      offlineSignedOut = true;
      return null;
    }
  }

  let accountRead: Promise<void> | undefined;
  function resyncAccount() {
    return accountRead ??= siteLogin.siteAccount().then((current) => {
      if (signOutBusy || offlineSignedOut) return;
      const changed = account?.person !== current?.person || account?.sessionEndsAt !== current?.sessionEndsAt;
      account = current;
      if (changed) void outbox.sync(current);
    }, () => {}).finally(() => { accountRead = undefined; });
  }

  let account = $state<SiteAccount | null>(null);
  const accountReady = startAccount();
  let sharingOpen = $state(false);
  // Reader comments entry point: opening the panel through the header button
  // is the only way to reach threads whose block is off-screen (no pin) and
  // resolved threads after a reload, at every width.
  let commentsOpen = $state(false);
  let readerView = $state<ReturnType<typeof Reader>>();
  // Null while the first listing loads: the header neither badges nor names
  // a count in the meantime (never a false zero). 'unavailable' means the
  // listing failed or was never issued, so the header shows the plain name.
  let openCommentCount = $state<number | null | 'unavailable'>(null);
  let versionOpen = $state(false);
  let versionBusy = $state(false);
  let pageActionBusy = $state(false);
  let deleting = $state(false);
  let deleteOpener: HTMLElement | null = null;
  let deleteError = $state('');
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

  void accountReady.then((current) => {
    account = current;
    void outbox.sync(current);
  }, () => {});
  onMount(() => {
    const onOnline = () => {
      if (readPendingSignOut()) void resolveAccount().then((current) => { account = current; void outbox.sync(current); }, () => {});
      else outbox.onOnline();
    };
    const onVisibility = () => { void outbox.onVisibilityChange(document.visibilityState === 'visible'); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) void outbox.onPageShow(); };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      outbox.dispose();
      kept.close();
    };
  });
  $effect(() => { document.documentElement.lang = $locale; });
  $effect(() => {
    if (headerRequired) shown = null;
  });

  function choosePin(next: boolean, pointer = false) {
    if (!canFold) return;
    if (!next) {
      folding?.detach(pointer);
      if (tipSeen) preference?.markTipSeen();
    }
    storedPinned = next;
    detachedForVisit = false;
    shown = null;
    preference?.save(next);
  }

  function onHeaderRequest(via: PeekRequest['via']) {
    if (!canFold) return;
    if (via === 'leave') return folding?.leavePage(true);
    if (via === 'tap') return folding?.show('tap');
    if (pinned) {
      folding?.detach(false);
      detachedForVisit = true;
    } else if (!shown) folding?.show('keyboard');
  }

  function signOut() {
    error = '';
    copyStatus = '';
    if (outbox.hasPending()) {
      signOutOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      signOutConfirm = true;
      return;
    }
    void performSignOut();
  }

  async function performSignOut() {
    if (signOutBusy) return;
    signOutBusy = true; signOutConfirm = false; error = ''; copyStatus = '';
    const stored = await kept.owner();
    const mark = account?.person && account.sessionEndsAt
      ? { person: account.person, sessionEndsAt: account.sessionEndsAt }
      : stored?.person && stored.sessionEndsAt ? { person: stored.person, sessionEndsAt: stored.sessionEndsAt } : null;
    await eraseKept();
    try {
      const url = await requestLogout();
      clearPendingSignOut();
      location.assign(url);
    } catch (cause) {
      const status = requestStatus(cause);
      if (status === 401) { clearPendingSignOut(); account = null; location.assign('/'); }
      else if (kept.isInstalled() && (status === undefined || status >= 500)) { if (mark) recordPendingSignOut(mark); account = null; offlineSignedOut = true; }
      else error = pageError(cause, $translate('Impossible de se déconnecter.', 'Could not sign out.'));
    } finally { signOutBusy = false; }
  }

  async function cancelSignOut() {
    signOutConfirm = false;
    await tick();
    signOutOpener?.focus({ preventScroll: true });
  }

  async function copyOutboxText(text: string) {
    copyStatus = ''; error = '';
    try { await navigator.clipboard.writeText(text); copyStatus = $translate('Texte copié.', 'Text copied.'); }
    catch { error = $translate('Impossible de copier le texte.', 'Could not copy text.'); }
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
        denied: $translate('Tu n’as pas accès aux commentaires de cette page.', 'You do not have access to the comments of this page.'),
        forbidden: $translate('Accepte d’abord les conditions pour lire cette page.', 'Agree to read this page first.'),
        export_busy: $translate('D’autres téléchargements sont en cours. Réessaie dans quelques secondes.',
          'Other downloads are running. Try again in a few seconds.'),
        export_timeout: $translate('Le téléchargement a pris trop de temps et a été arrêté. Réessaie plus tard.',
          'The download took too long and was stopped. Try again later.'),
      });
    } finally {
      pageActionBusy = false;
    }
  }

  function askDelete() {
    deleteOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    deleteError = '';
    deleting = true;
  }

  async function cancelDelete() {
    if (pageActionBusy) return;
    deleting = false;
    await tick();
    deleteOpener?.focus({ preventScroll: true });
  }

  async function removePage() {
    if (!managedArtifactId || !page?.canDelete || pageActionBusy) return;
    pageActionBusy = true;
    deleteError = '';
    try {
      if (account?.artifacts) await artifactPublication.remove(managedArtifactId);
      else await pages.artifacts_delete({ artifactId: managedArtifactId, workspaceRef: 'personal' });
      location.assign('/');
    } catch (cause) {
      deleteError = pageError(cause, $translate('Impossible de supprimer la page.', 'The page could not be deleted.'));
      pageActionBusy = false;
    }
  }

  const canShareAction = $derived(!!gate?.canShare && !account?.readOnly);
  const actions = $derived([
    { value: 'copy', icon: Copy, label: $translate('Copier', 'Copy'), onclick: copyPage },
    { value: 'standalone', icon: ExternalLink, label: $translate('Ouvrir', 'Open'),
      accessibleName: $translate('Ouvrir seule', 'Open on its own'),
      onclick: () => {
        const page = new URL(location.href);
        page.searchParams.set('view', 'page');
        window.open(page.href, '_blank', 'noopener');
      } },
    ...(artifactId && gate?.owner?.isYou && (account?.artifacts || !account?.readOnly) ? [{
      value: 'version', icon: History, label: account?.artifacts ? $translate('Versions', 'Versions') :
        $translate('Publier une nouvelle version', 'Publish a new version'),
      onclick: () => { versionOpen = true; },
    }] : []),
    ...(page?.canDelete && !account?.readOnly ? [{
      value: 'delete', icon: Trash2, label: $translate('Supprimer', 'Delete'), danger: true,
      disabled: pageActionBusy, onclick: askDelete,
    }] : []),
  ]);
  const services = $derived.by((): HeaderService[] => {
    const result: HeaderService[] = [];
    if (reader && canFold) result.push({
      label: pinned ? $translate("Désépingler l'en-tête", 'Unpin the header') : $translate("Épingler l'en-tête", 'Pin the header'),
      tooltip: pinned
        ? $translate(`Désépingler l'en-tête (${shortcut})`, `Unpin the header (${shortcut})`)
        : $translate(`Épingler l'en-tête. ${shortcut} pour masquer`, `Pin the header. ${shortcut} to hide`),
      icon: pinned ? Pin : PinOff, pin: true, pressed: pinned, keyShortcuts: 'Alt+H', mobileBar: true,
      onclick: (event) => choosePin(!pinned, !!event?.detail),
    });
    if (gate?.commentsEnabled) {
      result.push({
        label: $translate('Commentaires', 'Comments'), accessibleName: commentsName,
        icon: MessageSquare, mobileBar: true,
        count: typeof openCommentCount === 'number' ? openCommentCount : undefined,
        expanded: commentsOpen, onclick: () => readerView?.toggleComments(),
      });
    }
    if (canShareAction) result.push({
      label: $translate('Partager', 'Share'), icon: Link2, popup: 'dialog',
      onclick: () => { sharingOpen = true; },
    });
    if (page) result.push({
      label: $translate('Actions de la page', 'Page actions'), icon: Ellipsis, items: actions,
      itemGroup: gate?.commentsEnabled && account?.artifacts ? {
        label: $translate('Télécharger les commentaires', 'Download comments'),
        items: [
          { value: 'comments-markdown', icon: Download, label: 'Markdown',
            accessibleName: $translate('Télécharger les commentaires (Markdown)', 'Download the comments (Markdown)'),
            disabled: pageActionBusy, onclick: () => saveComments('markdown') },
          { value: 'comments-json', icon: Download, label: 'JSON',
            accessibleName: $translate('Télécharger les commentaires (JSON)', 'Download the comments (JSON)'),
            disabled: pageActionBusy, onclick: () => saveComments('json') },
        ],
      } : undefined,
    });
    return result;
  });
</script>

<div class="app-surface" inert={(deleting && !!page) || signOutConfirm} class:reader-surface={reader} class:reader-with-header={reader && !standalone}
  class:reader-header-detached={reader && !standalone && !pinned}>
  {#snippet header()}
    <SharedHeader product="Pages" logoSrc="/SENT-logo-squared.svg" title={page?.title}
      accountName={account?.displayName || account?.email} accountEmail={account?.email}
      locale={$locale} languagePreference={$languagePreference} onLocaleChange={setLocale}
      onSignIn={() => location.assign(loginUrl())} onSignOut={signOut} {services} />
  {/snippet}
  {#if reader && !standalone}
    <FoldingHeader bind:this={folding} {pinned} {shown} {shortcut} canDetach={canFold} {tipSeen}
      onTip={() => {
        tipSeen = true;
        if (!detachedForVisit) preference?.markTipSeen();
      }}
      onShow={(mode) => { shown = mode; }} onClose={() => { shown = null; }}
      onShortcut={() => choosePin(false)} focusFrame={() => readerView?.focusFrame()}>
      {@render header()}
    </FoldingHeader>
  {:else if !standalone}
    {@render header()}
  {/if}

  {#if error || copyStatus || offlineSignedOut || eraseFailed || outboxState.sessionEnded || visibleOutbox.length}
    <div class="header-feedback">
      {#if error}<Alert tone="error" title={error} />{:else if copyStatus}<Alert tone="success" title={copyStatus} />{/if}
      {#if eraseFailed}
        <Alert tone="error" title={$translate('Copies non effacées. Réessaie.', 'Copies not erased. Try again.')}>
          {#snippet actions()}
            <Button size="sm" variant="secondary" onclick={() => void eraseKept()}>{$translate('Réessayer', 'Try again')}</Button>
          {/snippet}
        </Alert>
      {:else if offlineSignedOut}
        <Alert title={$translate('Copies effacées. La déconnexion finira quand l’app sera en ligne.', 'Copies erased. Sign-out will finish when the app is online.')} />
      {/if}
      {#if outboxState.sessionEnded}
        <Alert tone="error" title={$translate('Session terminée. Reconnecte-toi au retour du réseau.', 'Session ended. Sign in once you are back online.')} />
      {/if}
      {#snippet keptText(item: OutboxRecord)}
        {#if item.pageTitle}<p class="outbox-title">{item.pageTitle}</p>{/if}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for long comments.) -->
        <div class="outbox-text" role="region" tabindex="0" aria-label={$translate('Texte du commentaire', 'Comment text')}>{item.text}</div>
        <div class="outbox-actions">
          <Button size="sm" variant="secondary" aria-label={$translate('Copier le texte', 'Copy text')}
            onclick={() => void copyOutboxText(item.text)}>{$translate('Copier', 'Copy')}</Button>
          <Button size="sm" variant="secondary" onclick={() => void outbox.remove(item.id)}>{$translate('Supprimer', 'Delete')}</Button>
        </div>
      {/snippet}
      {#if waitingComments.length}
        <Alert title={waitingComments.length === 1
          ? $translate('En attente. Il partira quand l’app sera ouverte et en ligne.', 'Waiting. It will be sent when the app is open and online.')
          : $translate(`${waitingComments.length} commentaires en attente. Ils partiront quand l’app sera ouverte et en ligne.`,
            `${waitingComments.length} comments waiting. They will be sent when the app is open and online.`)}>
          <details open={waitingComments.length === 1}>
            <summary>{$translate('Commentaires en attente', 'Waiting comments')} ({waitingComments.length})</summary>
            <ul class="outbox-list">
              {#each waitingComments as item (item.id)}<li>{@render keptText(item)}</li>{/each}
            </ul>
          </details>
        </Alert>
      {/if}
      {#each visibleOutbox.filter((item) => item.status !== 'waiting') as item (item.id)}
        <Alert tone="error" title={$translate('Non envoyé. Ton texte reste ici.', 'Not sent. Your text stays here.')}>
          {@render keptText(item)}
        </Alert>
      {/each}
    </div>
  {/if}

  {#if !starting && !offlineSignedOut}
    {#if reader}
      <Reader bind:this={readerView} bind:gate bind:panelOpen={commentsOpen} bind:openThreadCount={openCommentCount}
        {accountReady} siteAccount={account} onLegacyAccount={(current) => { account = current; }}
        headerPinned={pinned} {headerHidden} {standalone} {onHeaderRequest} bind:headerRequired
        {outbox} onUnauthorized={() => void outbox.markUnauthorized()} onPersonChanged={resyncAccount} />
    {:else}
      <Upload {accountReady} />
    {/if}
  {/if}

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

{#if deleting && page}
  <ConfirmationDialog title={$translate('Supprimer la page ?', 'Delete the page?')} description={page.title}
    danger busy={pageActionBusy} onaccept={removePage} oncancel={cancelDelete}>
    {#if deleteError}<Alert tone="error" title={deleteError} />{/if}
  </ConfirmationDialog>
{/if}
{#if signOutConfirm}
  <ConfirmationDialog title={$translate('Ton texte non envoyé sera effacé.', 'Your unsent text will be erased.')}
    danger busy={signOutBusy} onaccept={() => void performSignOut()} oncancel={cancelSignOut} />
{/if}
