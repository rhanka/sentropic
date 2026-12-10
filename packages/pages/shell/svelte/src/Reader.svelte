<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { Alert, Button, CommentComposer, CommentLayer, formatAnchorLabel, Notification, type CommentLayerComposerContext, type CommentLayerCreatePayload, type CommentLayerFrameSource, type ReviewMode } from '@sentropic/design-system-svelte';
  import type { AnchorPayload, ReviewComment } from '@sentropic/design-system-review-core';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, requestCode, siteLogin } from './api.ts';
  import { translate } from './locale.ts';
  import { controlReaderBridge } from './reader-bridge.ts';
  import { CommentsRequestError, fetchCommentsContext, openReaderComments, type ReaderComments } from './reader-comments.ts';
  import { createReaderAgentPresence } from './reader-agent-presence.ts';
  import { connectReviewFrame } from './review-frame.ts';

  let { gate = $bindable(), accountReady, onLegacyAccount, panelOpen = $bindable(false), openThreadCount = $bindable<number | null | 'unavailable'>(null) }: {
    gate?: ReaderGate;
    onLegacyAccount: (account: Account) => void;
    accountReady: ReturnType<typeof siteLogin.siteAccount>;
    // Shell-held panel request (the header « Commentaires » button opens the
    // panel through this binding; picking a thread or closing the panel
    // writes back through it).
    panelOpen?: boolean;
    // Distinct open threads in the current listing, for the header badge.
    // Null means loading: the first listing has not settled yet, so the
    // header must neither badge nor name a count (never a false zero).
    // 'unavailable' means the listing failed or was never issued, so the
    // header shows the plain name without a count.
    openThreadCount?: number | null | 'unavailable';
  } = $props();
  let anchorSource = $state.raw<CommentLayerFrameSource | null>(null);
  let reviewAccess = $state<{ principal: string; canComment: boolean; lifecycle: boolean }>();
  let comments = $state<ReviewComment[]>([]);
  let commentsClient = $state<ReaderComments>();
  let commentError = $state('');
  let commentErrorSignIn = $state(false);
  // Reader-owned panel visibility (PR #53 B2): the layer never force-opens,
  // on any viewport, until the reader picks a thread. panelOpen is a shell
  // binding so the header button can open it; the layer still closes it.
  // Generation guard so a list() still in flight across resetReview() cannot
  // repopulate the previous release's threads (PR #53 MINOR 4).
  let reviewGeneration = 0;
  // First-listing gate for review mode: the layer judges attachment against
  // the agent the moment it renders in review mode, so entering review before
  // the frame is bound (or before the first listing settled) misjudges every
  // anchored thread as orphan and announces it. reviewMode stays 'view'
  // until the frame is bound and the context outcome is known — then the
  // first list() too when a comments client exists. The flip is deferred a
  // tick so the layer's watch join runs first.
  let contextDone = $state(false);
  let commentsSettled = $state(false);
  let commentsFailed = $state(false);
  let reviewMode = $state<ReviewMode>('view');
  // Write callbacks stay withheld unless the context grants them: read-only
  // readers see threads but no composer and no lifecycle buttons (PR #53 M1),
  // and Resolve/Reopen additionally require a mount that admits the lifecycle
  // tail (PR #53 M3).
  const canWrite = $derived(!!anchorSource && reviewAccess?.canComment === true);
  const canLifecycle = $derived(canWrite && reviewAccess?.lifecycle === true);
  const currentUser = $derived({
    actorId: reviewAccess?.principal ?? '', kind: 'human' as const,
    displayLabel: $translate('Vous', 'You'), color: '#64748b',
  });
  // Keep the header badge on the distinct open threads of the listing, but
  // report null (loading) until the first listing settles: the pre-listing
  // empty array must never read as a false zero count in the header name.
  // A failed or never-issued listing reports 'unavailable' so the header
  // leaves the loading name for the plain one.
  $effect(() => {
    let next: number | null | 'unavailable' = null;
    if (commentsFailed) next = 'unavailable';
    else if (commentsSettled) {
      const seen = new Set<string>();
      for (const row of comments) {
        if (row.state === 'open') seen.add(row.threadId);
      }
      next = seen.size;
    }
    if (next !== openThreadCount) openThreadCount = next;
  });
  // Deferred review-mode flip. The layer partitions the moment it renders
  // in review mode, so the flip waits until the first review partition
  // cannot meet stale handles: the frame bound (its watch join runs in the
  // trigger flush, a tick before the flip), or no anchored thread present
  // with a listing still able to arrive (no client once the context outcome
  // is known; with a client, the first list() settled and empty). Later
  // thread arrivals in review mode still meet the layer's own ordering —
  // a design system gap filed separately.
  $effect(() => {
    if (reviewMode === 'review' || !contextDone) return;
    if (commentsClient && !commentsSettled) return;
    if (!anchorSource && comments.length > 0) return;
    const generation = reviewGeneration;
    void tick().then(() => {
      if (disposed || generation !== reviewGeneration || reviewMode === 'review' || !contextDone) return;
      if ((commentsClient && !commentsSettled) || (!anchorSource && comments.length > 0)) return;
      reviewMode = 'review';
    });
  });
  // Human anchor label for the composer quote: element anchors minted on a
  // block without data-anchor-id carry only a CSS path (`p:nth-of-type(1)`),
  // which must never reach the reader. Text quotes and `#aid` labels stay on
  // the design system formatter; aid-less blocks read as a neutral label.
  function composerAnchorLabel(anchor: AnchorPayload | null): string {
    if (anchor?.t === 'element' && !anchor.aid) return get(translate)('Bloc sélectionné', 'Selected block');
    return formatAnchorLabel(anchor, 140);
  }
  let stopReview: (() => void) | undefined;
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let account = $state<Awaited<typeof accountReady>>(null);
  let handshake = $state(0);
  let saving = $state(false);
  let error = $state('');
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let agentMissing = $state(false);
  const agentPresence = createReaderAgentPresence((missing) => { agentMissing = missing; });
  // Dismissed banner stays dismissed for this page view: only a new gate
  // (openRelease) clears it, never a re-arm within the same view.
  let agentBannerDismissed = $state(false);
  // The notice reserves its layout row through a state class on the reader
  // instead of :has(): the repo declares no browser baseline covering it.
  // Mirrors the notice's own render condition (reading implies a non-consent
  // gate, so the notice branch is the one taken).
  const agentBannerShown = $derived(reading && agentMissing && gate?.commentsEnabled && !agentBannerDismissed);
  let frameKey = $state(0);
  let disposed = false;
  const sandbox = 'allow-scripts allow-same-origin';
  const readerError = artifactId ? 'Impossible d’ouvrir la page.' : 'The reader could not open this page.';

  onMount(() => {
    const onMessage = (event: MessageEvent) => { void handleMessage?.(event); };
    window.addEventListener('message', onMessage);
    void load();
    return () => {
      disposed = true;
      stopReview?.();
      agentPresence.reset();
      clearTimeout(renewal);
      window.removeEventListener('message', onMessage);
    };
  });

  function renew() {
    if (!artifactId || disposed) return;
    clearTimeout(renewal);
    // A fresh bridge asks for a new nonce after the 30 s cooldown and before the 55 s grant expires.
    renewal = setTimeout(refresh, 40_000);
  }

  async function refresh() {
    if (!artifactId || disposed) return;
    try {
      const access = await pages.readerGate();
      if (disposed) return;
      if (access.releaseId !== gate?.releaseId || access.consentRequired !== gate?.consentRequired) {
        reading = false;
        error = '';
        openRelease(artifactId, access);
      }
    } catch (cause) {
      if (gate?.channel) {
        resetReview();
        reading = false;
        gate = undefined;
        handleMessage = undefined;
      }
      error = pageError(cause, 'Impossible de renouveler l’accès à la page.');
    }
    if (!disposed && gate && !gate.consentRequired) {
      handshake += 1;
      renew();
    }
  }

  function openRelease(id: string, access: ReaderGate) {
    resetReview();
    agentBannerDismissed = false;
    handleMessage = controlReaderBridge(
      () => bridge,
      { artifactId: access.artifactId ?? id, releaseId: access.releaseId, targetOrigin: access.targetOrigin, channel: access.channel ?? 'stable' },
      pages,
      () => {
        reading = true;
        error = '';
        renew();
      },
      () => {
        if (!artifactId) reading = false;
        error = reading ? 'Impossible de renouveler l’accès à la page.' : readerError;
        renew();
      },
    );
    gate = access;
  }

  function resetReview() {
    stopReview?.();
    stopReview = undefined;
    anchorSource = null;
    reviewAccess = undefined;
    commentsClient = undefined;
    comments = [];
    commentError = '';
    commentErrorSignIn = false;
    panelOpen = false;
    contextDone = false;
    commentsSettled = false;
    commentsFailed = false;
    reviewMode = 'view';
    reviewGeneration += 1;
    agentPresence.reset();
  }

  async function reloadComments() {
    const client = commentsClient;
    if (!client || disposed) return;
    const generation = reviewGeneration;
    try {
      const rows = await client.list();
      if (!disposed && generation === reviewGeneration) {
        comments = rows;
        commentsFailed = false;
      }
    } catch (cause) {
      if (!disposed && generation === reviewGeneration) {
        commentError = commentsLoadError(cause);
        commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
        commentsFailed = true;
      }
    } finally {
      if (!disposed && generation === reviewGeneration) commentsSettled = true;
    }
  }

  function commentsLoadError(cause: unknown): string {
    const t = get(translate);
    if (cause instanceof CommentsRequestError && cause.status === 401) {
      return t('Reconnectez-vous pour voir les commentaires.', 'Sign in to view comments.');
    }
    return t('Les commentaires ne sont pas disponibles.', 'Comments are unavailable.');
  }

  function commentsWriteError(cause: unknown, kind: 'post' | 'resolve' | 'reopen' = 'post'): string {
    const t = get(translate);
    if (cause instanceof CommentsRequestError && cause.code === 'body_too_large') {
      return t('Le commentaire dépasse la limite de 8 Kio.', 'The comment exceeds the 8 KiB limit.');
    }
    if (!(cause instanceof CommentsRequestError)) {
      if (kind === 'resolve') return t('La résolution a échoué.', 'Resolving the thread failed.');
      if (kind === 'reopen') return t('La réouverture a échoué.', 'Reopening the thread failed.');
      return t('Le commentaire n’a pas pu être publié.', 'The comment could not be posted.');
    }
    // Auth and shape faults name the failed action (post, resolve, reopen) so a
    // Resolve failing with 401 does not read as a publish failure (R2 residual
    // of PR #53 MINOR 2). The 413 path stays action-independent: it names the
    // whole 64 Kio request, whatever the action.
    if (cause.status === 401) {
      if (kind === 'resolve') return t('Reconnectez-vous pour résoudre le fil.', 'Sign in to resolve the thread.');
      if (kind === 'reopen') return t('Reconnectez-vous pour rouvrir le fil.', 'Sign in to reopen the thread.');
      return t('Reconnectez-vous pour publier un commentaire.', 'Sign in to post a comment.');
    }
    if (cause.status === 403) {
      if (kind === 'resolve') return t('Votre accord est nécessaire pour résoudre le fil.', 'Your consent is required to resolve the thread.');
      if (kind === 'reopen') return t('Votre accord est nécessaire pour rouvrir le fil.', 'Your consent is required to reopen the thread.');
      return t('Votre accord est nécessaire pour publier un commentaire.', 'Your consent is required to post a comment.');
    }
    if (cause.status === 413) return t('La requête dépasse la limite de 64 Kio.', 'The request exceeds the 64 KiB limit.');
    if (cause.status === 400) {
      if (kind === 'resolve') return t('La demande de résolution est invalide.', 'The resolve request is invalid.');
      if (kind === 'reopen') return t('La demande de réouverture est invalide.', 'The reopen request is invalid.');
      return t('La demande de commentaire est invalide.', 'The comment request is invalid.');
    }
    if (kind === 'resolve') return t('La résolution a échoué.', 'Resolving the thread failed.');
    if (kind === 'reopen') return t('La réouverture a échoué.', 'Reopening the thread failed.');
    return t('Le commentaire n’a pas pu être publié.', 'The comment could not be posted.');
  }

  // A failed write rejects with the localized message so the design system
  // keeps the draft, shows its inline error, and never announces a success
  // that did not happen (PR #53 M2). The message surfaces inline only — the
  // top Alert stays for load failures (context/list) — so a write failure no
  // longer reads twice, with the Alert buried under the Drawer at 360 px
  // (R2-N1). A failed relist after a successful write only records the
  // listing error: the write itself must not read as failed.
  async function writeComment(run: () => Promise<void>, kind: 'post' | 'resolve' | 'reopen' = 'post') {
    commentError = '';
    commentErrorSignIn = false;
    try {
      await run();
    } catch (cause) {
      throw new Error(commentsWriteError(cause, kind));
    }
    await reloadComments();
  }

  // Without a comments client the callbacks below are unreachable (they are
  // exposed only under canWrite/canLifecycle, granted in the same tick as the
  // client), but a missing client must still reject — never read as success
  // with a cleared draft — so it routes through the same localized inline
  // path (R2-N5).
  const missingClient = () => Promise.reject(new CommentsRequestError(503));

  function createComment(payload: CommentLayerCreatePayload) {
    const client = commentsClient;
    return writeComment(() => client ? client.create(payload) : missingClient(), 'post');
  }

  function replyComment(threadId: string, body: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.reply(threadId, body) : missingClient(), 'post');
  }

  function closeThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, true) : missingClient(), 'resolve');
  }

  function reopenThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, false) : missingClient(), 'reopen');
  }

  function dismissAgentBanner() {
    agentBannerDismissed = true;
  }

  function reloadPublishedFrame() {
    // Reload only the published page frame: remounting it replays
    // reviewLoaded, and arm() covers a load whose event never fires.
    agentBannerDismissed = false;
    frameKey += 1;
    agentPresence.arm();
  }

  async function reviewLoaded(event: Event) {
    resetReview();
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (disposed) return;
    if (!reading || !id) {
      // Reader not yet activated (or no page id): threads are not loaded
      // yet, not failed. Keep the header on loading; a later frame load
      // may still issue the listing and name the count.
      return;
    }
    if (!access?.commentsEnabled) {
      // Comments off for this release: no listing will ever be issued, so
      // the header leaves the loading name for the plain one (reserved for
      // comments-off, though the button itself stays hidden).
      commentsSettled = true;
      commentsFailed = true;
      return;
    }
    const close = connectReviewFrame(event.currentTarget as HTMLIFrameElement, access, (source) => { anchorSource = source; },
      { onHandshake: () => agentPresence.noteHandshake() });
    if (!close) {
      // Frame not yet bindable on this load: threads are not loaded yet.
      // Keep the header on loading; a later load may bind and list.
      return;
    }
    stopReview = close;
    agentPresence.arm();
    // The context outcome unblocks review mode (with the first listing when
    // a client exists); a failed context still unblocks it, without threads.
    const markContextDone = () => { if (!disposed && stopReview === close) contextDone = true; };
    try {
      const context = await fetchCommentsContext(id, access.releaseId);
      if (stopReview === close && context.releaseId === access.releaseId) {
        reviewAccess = { principal: context.principal, canComment: context.canComment, lifecycle: context.lifecycle === true };
        commentsClient = openReaderComments(id, access.releaseId, context);
        void reloadComments();
      } else if (stopReview === close) {
        // The context names another release, so no client will ever list;
        // the header settles on the plain name, not on loading forever.
        commentsSettled = true;
        commentsFailed = true;
      }
      markContextDone();
    } catch (cause) {
      markContextDone();
      // No client will ever list for this release, so the header leaves the
      // loading name for the plain one; the error below stays the signal.
      if (!disposed && stopReview === close) {
        commentsSettled = true;
        commentsFailed = true;
      }
      // The published page stays usable, but a failed comments context must
      // say so instead of silently hiding threads and the composer (PR #53 B3).
      if (disposed || stopReview !== close) return;
      commentError = commentsLoadError(cause);
      commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
    }
  }

  async function load() {
    try {
      let id = artifactId;
      if (id) {
        account = await accountReady;
        if (!account) {
          location.replace(loginUrl());
          return;
        }
      } else {
        const current = await siteLogin.artifactSession();
        if (!current) {
          location.replace('/_session/start');
          return;
        }
        if (!current.canRead) {
          error = 'You do not have access to this page.';
          return;
        }
        onLegacyAccount(current.account);
        id = current.artifactId;
      }
      const access = await pages.readerGate();
      openRelease(id, access);
      if (!access.consentRequired) renew();
    } catch (cause) {
      error = artifactId ? pageError(cause, readerError) : readerError;
    }
  }

  async function consent() {
    if (!gate || saving) return;
    saving = true;
    error = '';
    try {
      await grantPageConsent(gate.releaseId);
      gate.consentRequired = false;
      renew();
    } catch (cause) {
      // A release refusal means the gate snapshot may be stale (republished
      // while the consent screen was open) or the store lagging: refresh the
      // gate so the next attempt uses the current release instead of looping
      // on the refused one.
      const code = requestCode(cause);
      if (artifactId && (code === 'release_not_visible' || code === 'release_mismatch')) {
        try {
          const access = await pages.readerGate();
          if (!disposed) openRelease(artifactId, access);
        } catch { /* Fall through to the refusal message below. */ }
      }
      error = artifactId ? pageError(cause, 'Impossible d’enregistrer votre accord.') : 'Reader consent could not be saved.';
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  {#if reading && artifactId}
    <link rel="icon" href={'/api/artifacts_favicon?' + new URLSearchParams({ pageId: artifactId })}>
  {/if}
</svelte:head>

<main class="reader" class:agent-missing={agentBannerShown} lang={artifactId ? undefined : 'en'}>
  {#if error}<Alert class="reader-error" tone="error" title={error} />{/if}
  {#if gate?.consentRequired}
    <section class="reader-consent" aria-labelledby="reader-heading">
      <h2 id="reader-heading">{artifactId ? $translate('Ouvrir la page publiée', 'Open the published page') : 'Reader consent'}</h2>
      <p>{artifactId ? $translate('Le contenu publié s’affiche dans un cadre séparé après votre accord.', 'Published content loads in a separate frame after you give consent.') : 'Allow this published page to open in the Pages reader.'}</p>
      {#if account?.readOnly}
        <p>{$translate('La lecture de cette version nécessite un accord déjà enregistré.', 'An existing consent is required to read this version.')}</p>
      {:else}
        <Button onclick={consent} disabled={saving}>{artifactId ? $translate('Autoriser la lecture', 'Allow reader') : 'Allow reader'}</Button>
      {/if}
    </section>
  {:else if gate}
    {#key handshake}
      <iframe bind:this={bridge} title={artifactId ? 'Connexion au lecteur' : 'Reader bridge'} src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden></iframe>
    {/key}
    {#if reading}
      {@const { targetOrigin } = gate}
      {#if agentMissing && gate?.commentsEnabled && !agentBannerDismissed}
        <!-- Neutral copy: from the cross-origin parent a failed frame load and a CSP-blocked agent are indistinguishable. -->
        <div class="reader-agent-missing"><Notification title="Les commentaires ne sont pas disponibles sur cette page." dismissible dismissLabel="Fermer" onDismiss={dismissAgentBanner}>
          {#snippet actions()}
            <Button variant="secondary" onclick={reloadPublishedFrame}>Recharger</Button>
          {/snippet}
        </Notification></div>
      {/if}
      {#snippet frame()}
        {#key frameKey}
          <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={targetOrigin + '/index.html'} {sandbox} allow="clipboard-write" onload={reviewLoaded}></iframe>
        {/key}
      {/snippet}
      {#if gate.commentsEnabled}
        {#if commentError && !agentMissing}
          <!-- While the agent is missing the banner above already says comments
            are unavailable (and stays authoritative through dismiss): a second
            in-flow Alert would double the signal and shrink the published page. -->
          <Alert class="reader-error" tone="error" title={commentError}>
            {#if commentErrorSignIn}
              {#snippet actions()}
                <Button size="sm" onclick={() => location.assign(artifactId ? loginUrl() : '/_session/start')}>
                  {$translate('Se reconnecter', 'Sign in again')}
                </Button>
              {/snippet}
            {/if}
          </Alert>
        {/if}
        {#snippet readerComposer(context: CommentLayerComposerContext)}
          <CommentComposer
            author={currentUser}
            quotePreview={composerAnchorLabel(context.anchor)}
            anchorError={context.error}
            autofocus trapFocus
            onSubmit={context.submit} onCancel={context.cancel} />
        {/snippet}
        <CommentLayer class="reader-review" mode={reviewMode} {frame} {anchorSource} {comments}
          target={{ kind: 'artifact', id: gate.artifactId ?? artifactId ?? '' }} artifactVersion={gate.releaseId}
          {currentUser}
          canComment={canWrite} {panelOpen} composer={readerComposer}
          onPanelClose={() => { panelOpen = false; }}
          onSelect={(threadId) => { if (threadId) panelOpen = true; }}
          onCreate={canWrite ? createComment : undefined} onReply={canWrite ? replyComment : undefined}
          onResolve={canLifecycle ? closeThread : undefined} onReopen={canLifecycle ? reopenThread : undefined} />
      {:else}
        {@render frame()}
      {/if}
    {/if}
  {/if}
</main>
