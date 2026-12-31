<script lang="ts">
  import ReviewCapture from './selection/ReviewCapture.svelte';
  import DialogActions from './DialogActions.svelte';
  import { onMount, setContext, tick, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import { Alert, Button, REVIEW_LABELS_FR, CommentComposer, CommentLayer, Notification, type CommentLayerComposerContext, type CommentLayerCreatePayload, type CommentLayerFrameSource, type ReviewMode } from '@sentropic/design-system-svelte';
  import { readerAnchorLabel } from './reader-anchor-label.ts';
  import { approveCommentContext, hiddenCharactersMessage, type ApproveComment } from './comment-labels.ts';
  import { sameCommentText } from '../../../core/src/review/origin.ts';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, requestCode, requestStatus, siteLogin } from './api.ts';
  import { locale, translate } from './locale.ts';
  import { controlReaderBridge, type ReaderBridge } from './reader-bridge.ts';
  import { CommentsRequestError, fetchCommentsContext, openReaderComments, retryCommentRead, type ReaderComments, type ReaderRow } from './reader-comments.ts';
  import { createCommentsWait } from './reader-comments-wait.ts';
  import { createReaderAgentPresence } from './reader-agent-presence.ts';
  import { createReaderFollow, normalizeFollow, normalizeWrites, type ReaderFollow, type ReaderFollowState } from './reader-follow.ts';
  import { publishedFrameUrl } from './reader-location.ts';
  import { destinationPath, readLinkRequest, readLinkUrl, readNavigationRequest, type NavigationRequest } from './reader-navigation.ts';
  import { adoptNavigationFrame, type NavigationFrame } from './navigation-frame.ts';
  import { connectReviewFrame, createUnattachedSource } from './review-frame.ts';
  import { headerReplies, peekLimiter, readHeaderMessage } from './reader-header.ts';
  import type { PeekRequest } from '../../../core/src/header-contract.ts';
  import { createDraftStore, type OrphanDraft, type ParkedDraft } from './selection/drafts.ts';

  // A link that waits for an answer keeps the exact binding it was read
  // from, so an explicit confirm can prove the request still holds before the
  // shell opens it: another page (`request`) or another site (`url`).
  type LinkTarget = { request: NavigationRequest; url?: undefined } | { url: string; request?: undefined };
  type PendingNavigation = LinkTarget & { losesText: boolean; frame: Window; targetOrigin: string; releaseId: string };
  type HeldRequest = { target: LinkTarget; frame: Window; timer: ReturnType<typeof setTimeout> };

  let { gate = $bindable(), accountReady, onLegacyAccount, panelOpen = $bindable(false),
    openThreadCount = $bindable<number | null | 'unavailable'>(null),
    headerPinned = true, headerHidden = false, standalone = false, onHeaderRequest, headerRequired = $bindable(false) }: {
    gate?: ReaderGate;
    headerPinned?: boolean;
    headerHidden?: boolean;
    standalone?: boolean;
    onHeaderRequest?: (via: PeekRequest['via']) => void;
    headerRequired?: boolean;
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
  let reading = $state(false);
  let anchorSource = $state.raw<CommentLayerFrameSource | null>(null);
  let agentMissing = $state(false);
  // A late load resets the notice before the handshake. Keep the page
  // source and its write access until selection actually becomes ready.
  let selectionFailed = $state(false);
  const pageOnly = $derived(!anchorSource || selectionFailed);
  const agentPresence = createReaderAgentPresence((missing) => {
    agentMissing = missing;
    if (missing) selectionFailed = true;
  });
  // The shell can target the release before the frame can locate individual anchors.
  const layerSource = $derived(anchorSource ?? (reading && gate?.commentsEnabled
    ? createUnattachedSource(gate.releaseId, agentMissing) : null));
  let reviewAccess = $state<{ principal: string; canComment: boolean; canModerate: boolean; lifecycle: boolean }>();
  // The listener line of the page, for its owner only: the panel shows it,
  // and a moved writes mark loads the comments again.
  let followState = $state<ReaderFollowState | null>(null);
  let followPoll: ReaderFollow | undefined;
  $effect(() => { const open = panelOpen; followPoll?.setOpen(open); });
  // Unsent texts live here, not in ReviewCapture: a republication unmounts
  // the reading view, and only the Reader outlives it. `writing` counts the
  // sends in flight (a reply, a block, the whole page), so a field created
  // during a send cannot resurrect a text the answer has just emptied.
  const drafts = createDraftStore();
  let keptDraftVersion = $state(0);
  let parked = $state.raw<ParkedDraft>();
  let orphans = $state<OrphanDraft[]>([]);
  let focusKey = $state<string>();
  let writing = $state(0);
  // Retry ids for lost answers, kept across releases for the same signer.
  const retryDrafts = new Map<string, object>();
  let comments = $state<ReaderRow[]>([]);
  let commentsClient = $state<ReaderComments>();
  let commentError = $state('');
  let commentErrorSignIn = $state(false);
  // Reader-owned panel visibility (PR #53 B2): the layer never force-opens,
  // on any viewport, until the reader picks a thread. panelOpen is a shell
  // binding so the header button can open it; the layer still closes it.
  // Generation guard so a list() still in flight across resetReview() cannot
  // repopulate the previous release's threads (PR #53 MINOR 4).
  let reviewGeneration = 0;
  // Wait for the first listing and let the layer register pending anchors
  // before review mode can announce any of them as missing.
  let contextDone = $state(false);
  let commentsSettled = $state(false);
  let commentsFailed = $state(false);
  // A listing arrived: only then may the panel say that there is no comment.
  let commentsListed = $state(false);
  // Asks for the comments again after a failure (the button of the message).
  let retryComments = $state<() => Promise<void>>();
  let commentsRetrying = $state(false);
  // Says that the comments are not there when they take longer; comments that arrive later still show.
  // One wait for the context and the listing; the button asks again for the one that is missing.
  let lateRetry: () => Promise<void>;
  const commentsWait = createCommentsWait(() => {
    if (disposed) return;
    commentError = commentsLoadError(undefined);
    commentsFailed = true;
    retryComments = lateRetry;
    commentsRetrying = false;
  });
  let reviewMode = $state<ReviewMode>('view');
  // Write callbacks stay withheld unless the context grants them: read-only
  // readers see threads but no composer and no lifecycle buttons (PR #53 M1),
  // and Resolve/Reopen additionally require a mount that admits the lifecycle
  // tail (PR #53 M3).
  const canWrite = $derived(!!layerSource && reviewAccess?.canComment === true);
  let layer = $state<ReturnType<typeof CommentLayer>>();
  let composer = $state<ReturnType<typeof CommentComposer>>();
  let capture = $state<ReturnType<typeof ReviewCapture>>();
  let activeId = $state<string | null>(null);
  const labels = $derived($locale === "fr" ? REVIEW_LABELS_FR : { dateLocale: "en" });

  let invoker: HTMLElement | undefined;
  function rememberPin(pin: HTMLElement) {
    if (!panelOpen) invoker = pin;
  }
  function commentsButton() {
    if (headerHidden) return publishedFrame;
    return document.querySelector<HTMLElement>('.reader-surface .site-control[aria-expanded]:not([aria-haspopup])');
  }
  function closePanel() {
    if (writing) return;
    panelOpen = false;
    activeId = null;
    const previous = invoker;
    void tick().then(() => {
      if (!panelOpen) (previous?.isConnected && !previous.closest('[inert]') ? previous : commentsButton())?.focus({ preventScroll:true });
    });
    invoker = undefined;
  }
  export function toggleComments() {
    if (composer || capture?.drafting() || writing) return;
    if (panelOpen) return closePanel();
    invoker = commentsButton() ?? undefined;
    panelOpen = true;
  }
  function startLegacyCapture() {
    if (!canWrite || reviewMode !== 'review' || composer) return;
    closePanel();
    layer?.startCapture();
  }
  const canLifecycle = $derived(canWrite && reviewAccess?.lifecycle === true);
  // Editing is the author's alone. Deleting is the author's or a platform administrator's.
  const canModerate = $derived(reviewAccess?.canModerate === true && reviewAccess.lifecycle);
  const currentUser = $derived({
    actorId: reviewAccess?.principal ?? '', kind: 'human' as const,
    displayLabel: $translate('Tu', 'You'), color: '#64748b',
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
  $effect(() => {
    if (reviewMode === 'review' || !contextDone) return;
    if (commentsClient && !commentsSettled) return;
    if (!layerSource && comments.length > 0) return;
    const generation = reviewGeneration;
    void tick().then(() => {
      if (disposed || generation !== reviewGeneration || reviewMode === 'review' || !contextDone) return;
      if ((commentsClient && !commentsSettled) || (!layerSource && comments.length > 0)) return;
      reviewMode = 'review';
    });
  });
  let stopReview: (() => void) | undefined;
  let bridge = $state<HTMLIFrameElement>();
  // Shell-side state a browser test can observe, no behaviour change: `idle`
  // until the shell processes a bridge activation, then `reading-<n>` where n
  // counts those activations, a renewal's included. The bridge writes its own
  // ack before it posts `reader-active`, so only this attribute proves the
  // SHELL finished the activation a renewal asked for.
  let activations = $state(0);
  const readerState = $derived(reading ? `reading-${activations}` : 'idle');
  let account = $state<Awaited<typeof accountReady>>(null);
  let handshake = $state(0);
  let saving = $state(false);
  // Opening a page records the reader's consent without a click. The automatic
  // grant runs at most twice per page open (not per releaseId); past that, a
  // button asks.
  let consentFailed = $state(false);
  let autoConsentUsed = 0;
  const autoConsentAttempts = 2;
  let error = $state('');
  $effect(() => { headerRequired = !reading && (!!error || !!(gate?.consentRequired && (account?.readOnly || consentFailed))); });
  let handleMessage: ReaderBridge | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  // Renewal bookkeeping. A mobile tab runs no timer while it sleeps, and its
  // first request on wake often fails before the network is back: a failed
  // renewal is retried with backoff instead of ending the reading, and a wake
  // renews at once when the wall clock shows the grant is due.
  let renewalFailures = 0;
  let lastActive = 0;
  let lastAttempt = 0;
  let refreshing = false;
  // The panel opens when it can tell: a listing arrived, and its threads have a source to go by.
  const panelReady = $derived((commentsListed || comments.length > 0) && (layerSource !== null || comments.length === 0));
  // Dismissed banner stays dismissed for this page view: only a new gate
  // (openRelease) clears it, never a re-arm within the same view.
  let agentBannerDismissed = $state(false);
  // The notice reserves its layout row through a state class on the reader
  // instead of :has(): the repo declares no browser baseline covering it.
  // Mirrors the notice's own render condition (reading implies a non-consent
  // gate, so the notice branch is the one taken).
  const agentBannerShown = $derived(reading && agentMissing && gate?.commentsEnabled && !agentBannerDismissed);
  let frameKey = $state(0);
  let publishedFrame = $state<HTMLIFrameElement>();
  export function focusFrame() {
    publishedFrame?.focus({ preventScroll: true });
  }
  function headerTarget() {
    if (publishedFrame?.isConnected && gate) {
      return { frame: publishedFrame, origin: gate.targetOrigin, release: gate.releaseId };
    }
  }
  const replies = headerReplies(headerTarget, () => !standalone && headerPinned);
  const allowPeek = peekLimiter();
  // Leave traffic must not consume the frame's reveal budget.
  const allowLeave = peekLimiter();
  $effect(() => { replies.changed(!standalone && headerPinned); });

  function receiveHeaderRequest(event: MessageEvent) {
    const target = headerTarget();
    if (!target) return;
    const request = readHeaderMessage(event, {
      frame: target.frame.contentWindow, targetOrigin: target.origin, reading: true,
    });
    if (request === 'hello') return replies.hello(target);
    if (!request || standalone) return;
    if (request === 'leave') {
      if (allowLeave(performance.now())) onHeaderRequest?.(request);
      return;
    }
    if (request === 'shortcut' && document.activeElement !== target.frame) return;
    if (request === 'tap' && headerPinned) return;
    if (allowPeek(performance.now())) onHeaderRequest?.(request);
  }
  let navigationNotice = $state<HTMLDivElement>();
  // Raw state: the snapshot holds the published frame's Window, which must
  // never be proxied.
  let pendingNavigation = $state.raw<PendingNavigation | null>(null);
  // Load bookkeeping for the mounted published frame (see reviewLoaded). The
  // counter belongs to one frame ELEMENT: a frameKey bump and the release
  // replacement remount both publish a new element, so identity resets it.
  let loadedFrame: HTMLIFrameElement | undefined;
  let frameLoads = 0;
  let disposed = false;
  // One proof spends one opening. A proof arrives only over the frame's private
  // channel, for a trusted click, tap or Enter inside the frame (see
  // navigation-frame.ts); the reader window's own activation spends nothing. An
  // activation and the request that spends it may cross in either task order, so
  // each side holds the other briefly; a held request pairs with the next proof,
  // after one turn for a proved link request to claim that proof first.
  const proofValidMs = 1_000;
  const heldRequestMs = 500;
  let navFrame: NavigationFrame | undefined;
  let navBinding: { frame: Window; targetOrigin: string; releaseId: string } | undefined;
  // A transfer from a replaced frame document waits here, unlistened, until the replaced
  // document's load proves the bound channel dead and this one may be adopted.
  let navCandidate: { frame: Window; targetOrigin: string; releaseId: string; port: MessagePort } | undefined;
  // A channel superseded only because its probe timed out silent stays open
  // until it is closed for good: a late alive reply restores it as the bound
  // channel (see reviveSuperseded).
  let navSuperseded: NavigationFrame | undefined;
  // The transfer whose arrival probe is in flight, when it is: only this first
  // candidate may be adopted on that probe, and load-time adoption leaves it
  // to the probe that is already running.
  let navArrival: { port: MessagePort } | undefined;
  let lastProof = 0;
  let lastSpentAt = 0;
  let proofBank: { counter: number; expiresAt: number }[] = [];
  let heldRequest: HeldRequest | undefined;
  let pairing: { timer: ReturnType<typeof setTimeout> } | undefined;
  const sandbox = 'allow-scripts allow-same-origin';
  const readerError = artifactId ? 'Impossible d’ouvrir la page.' : 'The reader could not open this page.';

  onMount(() => {
    const onMessage = (event: MessageEvent) => {
      receiveHeaderRequest(event);
      offerFrameBind(event);
      offerNavigation(event);
      openLink(event);
      void handleMessage?.(event);
    };
    // Escape cancels a pending confirmation from anywhere in the shell: the
    // reader must be able to dismiss the destination it did not ask for.
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !pendingNavigation) return;
      event.preventDefault();
      cancelNavigation();
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('keydown', onKeydown);
    window.addEventListener('hashchange', followHash);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', restored);
    void load();
    return () => {
      disposed = true;
      pendingNavigation = null;
      navFrame?.close();
      navFrame = undefined;
      navSuperseded?.close();
      navSuperseded = undefined;
      navArrival = undefined;
      navBinding = undefined;
      navCandidate?.port.close();
      navCandidate = undefined;
      resetProofs();
      stopReview?.();
      followPoll?.stop();
      agentPresence.reset();
      commentsWait.end();
      clearTimeout(renewal);
      replies.stop();
      handleMessage?.stop();
      window.removeEventListener('message', onMessage);
      window.removeEventListener('keydown', onKeydown);
      window.removeEventListener('hashchange', followHash);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', restored);
    };
  });

  // Follows the shell fragment in the mounted frame: Location.replace is a
  // same-document navigation (fragment only) that adds no joint history entry,
  // so Back, Forward and a clear move the shell entry, not one the frame owns.
  function followHash() {
    const target = publishedFrame?.contentWindow;
    // A cleared fragment replaces with a bare `#`: dropping it outright reloads the page.
    if (target && gate) target.location.replace(publishedFrameUrl(gate.targetOrigin, location.hash, standalone) + (location.hash.length > 1 ? '' : '#'));
  }

  function toolArmed() {
    // Only a tool that is actually armed blocks frame proofs: the capture tool
    // or its draft, a composer, or a legacy block capture in flight (the bound
    // source reports it across its capture await; its panel is already closed).
    const legacy = (anchorSource as (CommentLayerFrameSource & { legacyArmed?: () => boolean }) | null)
      ?.legacyArmed?.() === true;
    return capture?.toolArmed() === true || capture?.drafting() === true || legacy || !!composer;
  }

  function resetProofs() {
    proofBank = [];
    if (heldRequest) clearTimeout(heldRequest.timer);
    if (pairing) clearTimeout(pairing.timer);
    heldRequest = pairing = undefined;
  }

  function pruneProofs() {
    const now = Date.now();
    proofBank = proofBank.filter((proof) => proof.expiresAt > now);
  }

  function actAuthorized(target: LinkTarget, frame: Window) {
    if (!gate || pendingNavigation || toolArmed()) return;
    // Spending the proof flushes every other proof and held request: one
    // activation opens one thing, and nothing banked earlier survives it.
    resetProofs();
    lastSpentAt = Date.now();
    const losesText = target.request !== undefined && drafts.hasText();
    if (gate.confirmLinks || losesText) {
      pendingNavigation = { ...target, losesText, frame, targetOrigin: gate.targetOrigin, releaseId: gate.releaseId };
    } else openNow(target);
  }

  // A request with no proof of its own (a page posting `pages.navigate.v1` from
  // its own control, or a posted outside link): spend a banked proof at once, or
  // hold the request briefly for the proof its click is still sending.
  function timingRequest(target: LinkTarget, frame: Window) {
    if (!gate || pendingNavigation) return;
    if (toolArmed()) { resetProofs(); return; }
    // A request that lands in the same burst as an opening just spent belongs
    // to that same gesture: holding it for a later proof would open a second
    // thing for one click.
    if (Date.now() - lastSpentAt < 100) return;
    pruneProofs();
    if (proofBank.length) { proofBank.shift(); actAuthorized(target, frame); return; }
    if (heldRequest) return;
    const held: HeldRequest = { target, frame, timer: setTimeout(() => { if (heldRequest === held) heldRequest = undefined; }, heldRequestMs) };
    heldRequest = held;
  }

  // The frame never moves the tab: it posts `pages.navigate.v1`, and a click
  // inside the frame opens the page it names. A script of the page gets nothing
  // without a click in the frame, and a click anywhere in the reader window
  // spends nothing. One pending confirmation at a time: a later request cannot
  // replace the destination the reader is already being asked to accept. The
  // shell asks only when a text that was not sent would be lost, or when the
  // instance wants a question.
  function offerNavigation(event: MessageEvent) {
    const frame = publishedFrame?.contentWindow;
    const request = readNavigationRequest(event, { frame, targetOrigin: gate?.targetOrigin, reading });
    if (!request || !frame || !gate) return;
    timingRequest({ request }, frame);
  }

  // One activation message over the private channel: proof that one trusted
  // activation just happened inside this exact frame document. A second
  // activation from the same gesture (a label's two clicks, an Enter and the
  // click it generates) reaches the reader within a few tasks of the spend it
  // fed; drop it unless a held request is still waiting for it.
  function proofArrived() {
    const binding = navBinding;
    const frame = publishedFrame?.contentWindow;
    if (!binding || !gate || !frame || frame !== binding.frame || gate.targetOrigin !== binding.targetOrigin
      || gate.releaseId !== binding.releaseId || !reading) return;
    lastProof += 1;
    if (toolArmed()) { resetProofs(); return; }
    if (pendingNavigation) return;
    if (heldRequest && heldRequest.frame === frame && Date.now() - lastSpentAt < 100) { resetProofs(); return; }
    if (heldRequest && heldRequest.frame === frame && !pairing) {
      const timer = setTimeout(() => {
        pairing = undefined;
        const held = heldRequest;
        heldRequest = undefined;
        if (held && publishedFrame?.contentWindow === held.frame) actAuthorized(held.target, held.frame);
      }, 0);
      pairing = { timer };
      return;
    }
    if (!heldRequest && Date.now() - lastSpentAt < 100) return;
    pruneProofs();
    proofBank = [{ counter: lastProof, expiresAt: Date.now() + proofValidMs }];
  }

  // An outside link the injected script proved over the private channel: the
  // transport itself is the proof, so a valid address opens at once (through the
  // same confirmation and text-loss checks as every other opening).
  function portLink(data: unknown) {
    const binding = navBinding;
    const frame = publishedFrame?.contentWindow;
    if (!binding || !gate || !frame || frame !== binding.frame || gate.targetOrigin !== binding.targetOrigin
      || gate.releaseId !== binding.releaseId || !reading) return;
    const url = readLinkUrl(data, location.hostname);
    if (!url) return;
    if (toolArmed()) { resetProofs(); return; }
    if (pendingNavigation) return;
    if (Date.now() - lastSpentAt < 100) return;
    actAuthorized({ url }, frame);
  }

  function openNow({ request, url }: LinkTarget) {
    // Destination authorization and consent run on the destination page; the
    // shell only opens the configured site, in this same tab, with no query.
    if (request) location.assign(destinationHref(request));
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  // A link of the page to another site opens in a new tab. The frame has no popups; the reader opens the tab, without
  // `opener` or referrer, so the other site learns nothing of the page. The injected script sends its links over the
  // private channel (portLink), so a script of the page gets no tab without a click in the frame, and one click opens
  // one thing at most. A link posted by the page itself spends a banked proof the same way a posted page request does.
  function openLink(event: MessageEvent) {
    const frame = publishedFrame?.contentWindow;
    const url = readLinkRequest(event, { frame, targetOrigin: gate?.targetOrigin, reading }, location.hostname);
    if (!url || !frame || !gate) return;
    timingRequest({ url }, frame);
  }

  function confirmNavigation() {
    const pending = pendingNavigation;
    pendingNavigation = null;
    const frame = publishedFrame?.contentWindow;
    // A stale confirmation never navigates: the reader must still be reading,
    // on the same release and origin, and the request must come from the very
    // frame that is mounted now.
    if (!pending || !reading || !gate) return;
    if (frame !== pending.frame || gate.targetOrigin !== pending.targetOrigin || gate.releaseId !== pending.releaseId) return;
    openNow(pending);
  }

  // The URL parser trims trailing spaces from its input, so a fragment authored
  // as `#target ` would reach the destination shorn of that space and miss the
  // element it names. Only those trailing ASCII spaces are percent-encoded;
  // every other character of the accepted fragment reaches it verbatim.
  function destinationHref(request: NavigationRequest): string {
    const hash = request.hash.replace(/ +$/, (spaces) => '%20'.repeat(spaces.length));
    return new URL(destinationPath({ artifactId: request.artifactId, hash }), location.origin).href;
  }

  function cancelNavigation() {
    if (!pendingNavigation) return;
    pendingNavigation = null;
    resetProofs();
    // The confirmation took the keyboard; cancelling hands it back to the page
    // the reader was reading, so the next Tab continues from there.
    publishedFrame?.focus();
  }

  // A pending confirmation owns the keyboard the moment it appears: focus moves
  // to the safe choice (« Annuler »), never to the button that leaves the page,
  // so a stray Enter cannot navigate. The reference is the confirmation's own
  // bound host, never a document-wide button order.
  $effect(() => {
    if (!pendingNavigation) return;
    navigationNotice?.querySelector<HTMLButtonElement>('[data-modal-initial-focus]')?.focus();
  });

  // A pending confirmation belongs to one binding: replacing the frame,
  // replacing the release, or losing active reading invalidates it instead of
  // leaving a destination armed for a frame that is gone.
  $effect(() => {
    const pending = pendingNavigation;
    if (!pending) return;
    const frame = publishedFrame?.contentWindow;
    if (reading && gate && gate.releaseId === pending.releaseId
      && gate.targetOrigin === pending.targetOrigin && frame === pending.frame) return;
    pendingNavigation = null;
  });

  // A fresh bridge asks for a new nonce after the 30 s cooldown and before the 55 s grant expires.
  const renewAfter = 40_000;
  // Backoff for a failed renewal (gate error, bridge load error, missing nonce,
  // or activation failure). A retry that lands inside the activation cooldown
  // is deferred by the bridge controller, never dropped.
  const retryDelays = [2_000, 5_000, 10_000, 30_000];
  // A renewal failure stays silent while the page is displayed, until it repeats.
  const silentFailures = 2;
  const renewError = 'Impossible de renouveler l’accès à la page.';

  function schedule(delay: number) {
    if (!artifactId || disposed) return;
    clearTimeout(renewal);
    renewal = setTimeout(refresh, delay);
  }

  function renew() {
    schedule(renewAfter);
  }

  // A failed renewal never ends the reading by itself: the page stays displayed
  // and the renewal is retried (gate read, fresh bridge, activation).
  function renewalFailed(message: string) {
    handleMessage?.cancelNonce();
    renewalFailures += 1;
    if (!reading || renewalFailures > silentFailures) error = message;
    schedule(retryDelays[Math.min(renewalFailures, retryDelays.length) - 1]);
  }

  // Only an explicit refusal of the gate ends the reading: no session (401),
  // access withdrawn or page gone (403, 404). A network failure, a server
  // error or a lagging store is retried.
  const refused = (cause: unknown) => [401, 403, 404].includes(requestStatus(cause) ?? 0);

  // Timers do not run while a phone tab sleeps, and the timer clock can lag the
  // wall clock the grant expires on. Waking up (visible again, back online,
  // restored from the page cache) renews at once when a renewal is due or the
  // previous attempt did not complete (pending failure or no nonce yet).
  function wake() {
    followPoll?.setVisible(document.visibilityState === 'visible');
    if (document.visibilityState === 'hidden' || !artifactId || disposed || refreshing) return;
    if (!gate || gate.consentRequired) return;
    const due = reading && Date.now() - Math.max(lastActive, lastAttempt) >= renewAfter;
    const incomplete = renewalFailures > 0 || handleMessage?.waitingForNonce() === true;
    if (due || incomplete) void refresh();
  }

  function restored(event: PageTransitionEvent) {
    // The initial pageshow can arrive while the first bridge is receiving
    // its nonce. Remounting it then interrupts the in-flight activation.
    if (event.persisted) wake();
  }

  async function refresh() {
    if (!artifactId || disposed || refreshing) return;
    refreshing = true;
    clearTimeout(renewal);
    handleMessage?.cancelNonce();
    lastAttempt = Date.now();
    try {
      let access: ReaderGate;
      try {
        access = await pages.readerGate();
      } catch (cause) {
        if (disposed) return;
        if (!refused(cause)) {
          renewalFailed(pageError(cause, renewError));
          return;
        }
        resetReview();
        reading = false;
        gate = undefined;
        handleMessage?.stop();
        handleMessage = undefined;
        clearTimeout(renewal);
        renewalFailures = 0;
        error = pageError(cause, renewError);
        return;
      }
      if (disposed) return;
      const personChanged = gate !== undefined && gate.principal !== undefined && access.principal !== undefined
        && gate.principal !== access.principal;
      if (access.releaseId !== gate?.releaseId || access.consentRequired !== gate?.consentRequired || personChanged) {
        // A send in flight owns its field until the answer: opening the new
        // version now would recreate fields from a store the answer is about
        // to empty, and the text could be sent twice.
        if (writing) return schedule(1_000);
        reading = false;
        error = '';
        if (personChanged) {
          drafts.clearAll();
          parked = undefined;
          orphans = [];
          focusKey = undefined;
          retryDrafts.clear();
          resetReview();
        }
        openRelease(artifactId, access);
      }
      if (gate?.consentRequired) admit();
      else if (gate) {
        handshake += 1;
        handleMessage?.expectNonce();
        renew();
      }
    } finally {
      refreshing = false;
    }
  }

  function openRelease(id: string, access: ReaderGate) {
    focusKey = document.activeElement?.closest?.('[data-draft-key]')?.getAttribute('data-draft-key') ?? undefined;
    capture?.stash();
    resetReview(true);
    agentBannerDismissed = false;
    handleMessage?.stop();
    handleMessage = controlReaderBridge(
      () => bridge,
      { artifactId: access.artifactId ?? id, releaseId: access.releaseId, targetOrigin: access.targetOrigin, channel: access.channel ?? 'stable' },
      pages,
      () => {
        const firstActivation = !reading;
        reading = true;
        // The frame script opens its channel at parse time and the transfer binds
        // it whenever it arrives, before the frame's load event settles. A renewal
        // activation keeps the bound channel unprobed: probing here could only
        // churn a live binding into dead clicks.
        if (publishedFrame) void ensureNavigationFrame(publishedFrame, false);
        if (firstActivation && access.commentsEnabled) {
          agentPresence.arm();
          startComments();
        }
        error = '';
        renewalFailures = 0;
        lastActive = Date.now();
        activations += 1;
        renew();
      },
      () => {
        if (!artifactId) {
          reading = false;
          error = readerError;
          return;
        }
        renewalFailed(reading ? renewError : readerError);
      },
    );
    gate = access;
  }

  function resetReview(preservePanel = false) {
    navFrame?.close();
    navFrame = undefined;
    navSuperseded?.close();
    navSuperseded = undefined;
    navArrival = undefined;
    navBinding = undefined;
    navCandidate?.port.close();
    navCandidate = undefined;
    lastProof = 0;
    resetProofs();
    stopReview?.();
    followPoll?.stop();
    followPoll = undefined;
    followState = null;
    stopReview = undefined;
    anchorSource = null;
    selectionFailed = false;
    reviewAccess = undefined;
    commentsClient = undefined;
    if (!preservePanel) {
      comments = [];
      activeId = null;
      panelOpen = false;
    }
    commentError = '';
    commentErrorSignIn = false;
    contextDone = false;
    commentsStarted = false;
    commentsSettled = false;
    commentsFailed = false;
    commentsListed = false;
    retryComments = undefined;
    commentsRetrying = false;
    commentsWait.end();
    reviewMode = 'view';
    reviewGeneration += 1;
    agentPresence.reset();
  }

  // Only the last listing, and the last context, asked for may change the page: an older one can end after it.
  let lastListing = 0;
  let lastOpening = 0;
  // A write whose answer was lost may still be saved: the next receipt row must not skip the listing.
  let writeUncertain = false;

  function expectComments(retry: () => Promise<void>) {
    lateRetry = retry;
    commentsWait.begin();
  }

  // A try that is late gives the button back, so an older try can end during the current one.
  let lastTry = 0;
  async function tryCommentsAgain() {
    if (!retryComments || commentsRetrying) return;
    const turn = ++lastTry;
    commentsRetrying = true;
    try { await retryComments(); } finally { if (turn === lastTry) commentsRetrying = false; }
  }

  async function reloadComments(afterApproval = false) {
    const client = commentsClient;
    if (!client || disposed) return;
    const generation = reviewGeneration;
    const turn = ++lastListing;
    const uncertain = writeUncertain;
    const awaited = () => !disposed && generation === reviewGeneration && turn === lastListing;
    expectComments(reloadComments);
    try {
      const rows = await client.list(awaited, () => { if (awaited()) commentsWait.answered(); });
      if (awaited()) {
        const known = new Map(comments.map(row => [row.id, row]));
        if (afterApproval || rows.some(row => {
          if (row.origin !== 'ai' && row.origin !== 'ai_approved') return false;
          const before = known.get(row.id);
          return before?.revision !== row.revision || before?.origin !== row.origin;
        })) {
          drafts.markKept();
          keptDraftVersion++;
        }
        comments = rows;
        commentsListed = true;
        commentsFailed = false;
        commentError = '';
        commentErrorSignIn = false;
        if (uncertain) writeUncertain = false;
      }
    } catch (cause) {
      if (awaited()) {
        commentError = commentsLoadError(cause);
        commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
        commentsFailed = true;
        retryComments = reloadComments;
      }
    } finally {
      if (awaited()) {
        commentsWait.end();
        commentsSettled = true;
      }
    }
  }

  function commentsLoadError(cause: unknown): string {
    const t = get(translate);
    if (cause instanceof CommentsRequestError && cause.status === 401) {
      return t('Reconnecte-toi pour voir les commentaires.', 'Sign in to view comments.');
    }
    return t('Les commentaires n’ont pas pu être chargés.', 'The comments could not be loaded.');
  }

  type CommentWrite = 'post' | 'resolve' | 'reopen' | 'edit' | 'delete';

  function commentsWriteError(cause: unknown, kind: CommentWrite = 'post'): string {
    const t = get(translate);
    if (kind === 'edit' || kind === 'delete') {
      const { status, code } = cause instanceof CommentsRequestError ? cause : { status: 0, code: '' };
      if (code === 'hidden_characters') return hiddenCharactersMessage[get(locale)];
      if (code === 'thread_closed') return t('Ce fil est fermé. Rouvre-le d’abord.', 'This thread is closed. Reopen it first.');
      if (code === 'not_author') return t('Ce commentaire n’est pas le tien.', 'This comment is not yours.');
      if (status === 401) return t('Reconnecte-toi, puis réessaie.', 'Sign in again, then retry.');
      // The server answers alike for a comment already deleted and for a right withdrawn since the page was opened.
      if (status === 403 || status === 404) return t('Ce commentaire n’existe plus, ou tu n’as plus le droit de le changer.',
        'This comment no longer exists, or you may no longer change it.');
      if (status === 409) return t('Ce commentaire a changé entre-temps. Vérifie-le, puis réessaie.', 'This comment changed in the meantime. Check it, then retry.');
      if (code !== 'body_too_large' && status !== 413) return kind === 'edit'
        ? t('Le commentaire n’a pas pu être modifié.', 'The comment could not be edited.')
        : t('Le commentaire n’a pas pu être supprimé.', 'The comment could not be deleted.');
    }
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
      if (kind === 'resolve') return t('Reconnecte-toi pour résoudre le fil.', 'Sign in to resolve the thread.');
      if (kind === 'reopen') return t('Reconnecte-toi pour rouvrir le fil.', 'Sign in to reopen the thread.');
      return t('Reconnecte-toi pour publier un commentaire.', 'Sign in to post a comment.');
    }
    if (cause.status === 403) {
      if (kind === 'resolve') return t('Ton accord est nécessaire pour résoudre le fil.', 'Your consent is required to resolve the thread.');
      if (kind === 'reopen') return t('Ton accord est nécessaire pour rouvrir le fil.', 'Your consent is required to reopen the thread.');
      return t('Ton accord est nécessaire pour publier un commentaire.', 'Your consent is required to post a comment.');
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
  async function writeComment(run: () => Promise<void | ReaderRow>, kind: CommentWrite = 'post') {
    const generation = reviewGeneration;
    try {
      const row = await run();
      if (disposed) return;
      if (generation !== reviewGeneration) return await reloadComments();
      if (row) {
        // The receipt is enough only when the list on screen is complete and no listing is running.
        const current = commentsListed && !commentsFailed && !commentsWait.running() && !writeUncertain;
        lastListing++;
        commentsWait.end();
        comments = [...comments.filter(item=>item.id !== row.id),row];
        if (kind !== 'edit') {
          if (!current) void reloadComments();
          return;
        }
      }
    } catch (cause) {
      if (!(cause instanceof CommentsRequestError && cause.status < 500)) writeUncertain = true;
      // An edit or a delete refused because the page is out of date: show the current state before the next try.
      if ((kind === 'edit' || kind === 'delete') && cause instanceof CommentsRequestError &&
          [403, 404, 409].includes(cause.status)) await reloadComments();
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

  // The counter covers the whole write, listing included: the field that
  // started the send is the one emptied by its answer.
  async function sendNew(run: () => Promise<void | ReaderRow>) {
    writing += 1;
    try { await writeComment(run); } finally { writing -= 1; }
  }

  function createComment(payload: CommentLayerCreatePayload) {
    const client = commentsClient;
    return sendNew(() => client ? client.create(payload) : missingClient());
  }

  function replyComment(threadId: string, body: string) {
    const client = commentsClient;
    // Just after a new version the field is usable before its listing
    // arrives: the client does not know the thread yet, so list first
    // instead of failing the reply with a spurious error.
    return sendNew(async () => {
      if (!commentsListed) await reloadComments();
      return client ? client.reply(threadId, body) : missingClient();
    });
  }

  function editComment(commentId: string, body: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.edit(commentId, body) : missingClient(), 'edit');
  }

  function deleteComment(commentId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.remove(commentId) : missingClient(), 'delete');
  }

  function closeThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, true) : missingClient(), 'resolve');
  }

  async function setFollowStopped(stopped: boolean) {
    const client = commentsClient;
    if (!client || !followState) throw new CommentsRequestError(403);
    await client.setFollowStopped(stopped);
    await followPoll?.askNow();
  }

  function reopenThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, false) : missingClient(), 'reopen');
  }

  setContext<() => ApproveComment | undefined>(approveCommentContext, () => canLifecycle ? approveComment : undefined);

  async function approveComment(id: string, revision: string, body: string): Promise<'approved' | 'changed'> {
    const client = commentsClient;
    if (!client || !canLifecycle) throw new CommentsRequestError(403);
    writing += 1;
    try {
      let saved: ReaderRow | undefined;
      try {
        saved = await client.approve(id, revision, body);
      } catch (cause) {
        const conflict = cause instanceof CommentsRequestError && cause.status === 409 && cause.code === 'conflict';
        if (client === commentsClient) {
          await reloadComments(conflict);
          if (conflict && client === commentsClient && !commentsFailed) return 'changed';
        }
        throw cause;
      }
      const confirmed = saved?.approval?.sameText && sameCommentText(saved.body, body);
      if (saved && confirmed && client === commentsClient && !disposed) {
        lastListing++;
        commentsWait.end();
        comments = comments.map(row => row.id === id ? saved : row);
        drafts.markKept();
        keptDraftVersion++;
      }
      await reloadComments(!confirmed);
      const current = comments.find(row => row.id === id);
      if (confirmed || (client === commentsClient && !commentsFailed && current?.approval?.sameText && sameCommentText(current.body, body))) {
        return 'approved';
      }
      throw new CommentsRequestError(503);
    } finally {
      writing -= 1;
    }
  }

  function dismissAgentBanner() {
    agentBannerDismissed = true;
  }

  // The injected script transfers one end of its channel at parse time. Adopt it at
  // once when nothing is bound to this window yet (the first document, or a remounted
  // frame element). While a channel is bound to this window, the transfer is the next
  // document's candidate only if the bound channel no longer answers: probe it on
  // arrival, close transfers that arrive while it answers, and adopt only the first
  // transfer seen while that probe runs, so a new document binds its parse-time
  // channel ahead of its own scripts instead of waiting for its load event.
  function offerFrameBind(event: MessageEvent) {
    if (!event.isTrusted || event.data !== 'pages.navigation.v1') return;
    const access = gate;
    if (!access || event.origin !== access.targetOrigin || event.ports.length !== 1) return;
    const port = event.ports[0];
    const source = event.source as Window | null;
    if (!source) return;
    const win = publishedFrame?.contentWindow as Window | undefined;
    if (win && source !== win) { port.close(); return; }
    const stash = () => {
      navCandidate?.port.close();
      navCandidate = { frame: source, targetOrigin: access.targetOrigin, releaseId: access.releaseId, port };
    };
    if (navFrame && navBinding?.frame === source) {
      const bound = navFrame;
      const frame = publishedFrame;
      if (!frame || frame.contentWindow !== source) { stash(); return; }
      if (navArrival) { port.close(); return; }
      navCandidate?.port.close();
      navCandidate = { frame: source, targetOrigin: access.targetOrigin, releaseId: access.releaseId, port };
      navArrival = { port };
      void bound.retained(frame).then((alive) => {
        if (navArrival?.port === port) navArrival = undefined;
        if (alive) {
          if (navCandidate?.port === port) navCandidate = undefined;
          port.close();
          return;
        }
        if (navCandidate?.port !== port || navFrame !== bound || disposed) { port.close(); return; }
        const now = gate;
        if (!now || now.targetOrigin !== access.targetOrigin || now.releaseId !== access.releaseId
          || publishedFrame?.contentWindow !== source) { port.close(); return; }
        navCandidate = undefined;
        adoptFrame(frame, port, now, bound);
      });
      return;
    }
    const frame = publishedFrame;
    if (!frame || frame.contentWindow !== source) { stash(); return; }
    navCandidate?.port.close();
    navCandidate = undefined;
    adoptFrame(frame, port, access);
  }

  function adoptFrame(frame: HTMLIFrameElement, port: MessagePort, access: NonNullable<typeof gate>, previous?: NavigationFrame) {
    const win = frame.contentWindow;
    if (!win || disposed) { port.close(); return; }
    resetProofs();
    lastProof = 0;
    const connection = adoptNavigationFrame(frame, access.targetOrigin, access.releaseId, port,
      () => { if (navFrame === connection) proofArrived(); },
      (data) => { if (navFrame === connection) portLink(data); },
      () => reviveSuperseded(connection));
    if (previous && navFrame === previous) {
      navSuperseded?.close();
      navSuperseded = previous;
    } else {
      navFrame?.close();
      navSuperseded?.close();
      navSuperseded = undefined;
    }
    navFrame = connection;
    navBinding = { frame: win, targetOrigin: access.targetOrigin, releaseId: access.releaseId };
  }

  // The bound channel was only silent past its probe reply window (its frame
  // thread was busy past the reply) and has now answered: the candidate that
  // replaced it on that timeout was adopted too early, so the answered channel
  // becomes the bound one again and the replacement closes.
  function reviveSuperseded(connection: NavigationFrame) {
    if (disposed || navSuperseded !== connection || navFrame === connection) return;
    const current = navFrame;
    navSuperseded = undefined;
    navFrame = connection;
    current?.close();
    resetProofs();
  }

  // Keep the bound channel while this exact window, origin and release hold it. A
  // load-time check (probe) may retire it only for the candidate of the document
  // that replaced it, and a renewal activation never probes. The first document
  // of a frame element is never probed at load: its channel bound at transfer.
  async function ensureNavigationFrame(frame: HTMLIFrameElement, probe: boolean) {
    const access = gate;
    const win = frame.contentWindow;
    if (!access || !win || disposed) return;
    const binding = navBinding;
    if (navFrame && binding && binding.frame === win && binding.targetOrigin === access.targetOrigin
      && binding.releaseId === access.releaseId) {
      if (!probe) return;
      if (await navFrame.retained(frame)) return;
      if (disposed || publishedFrame !== frame) return;
      // A silent channel with no candidate transfer behind it is a stall, not a
      // replaced document (a replacement transfers at parse, before its load):
      // keep the binding rather than lose this document's proofs for good.
      const stash = navCandidate;
      if (!stash || stash.frame !== win || stash.targetOrigin !== access.targetOrigin
        || stash.releaseId !== access.releaseId) return;
      // The arrival probe for this candidate is already running: it adopts the
      // candidate, keeping the silent channel open for a late reply.
      if (navArrival?.port === stash.port) return;
      navCandidate = undefined;
      adoptFrame(frame, stash.port, access, navFrame);
      return;
    }
    // No channel is bound to this window, origin and release: adopt the stashed
    // candidate for it, if any, closing whatever was bound before.
    const stash = navCandidate;
    if (stash && stash.frame === win && stash.targetOrigin === access.targetOrigin
      && stash.releaseId === access.releaseId) {
      navCandidate = undefined;
      adoptFrame(frame, stash.port, access);
      return;
    }
    navFrame?.close();
    navFrame = undefined;
    navSuperseded?.close();
    navSuperseded = undefined;
    navBinding = undefined;
    resetProofs();
    lastProof = 0;
  }

  function reloadPublishedFrame() {
    // Reload only the published page frame: remounting it replays
    // reviewLoaded, and arm() covers a load whose event never fires.
    agentBannerDismissed = false;
    // The frame that asked goes away, so its confirmation is stale.
    pendingNavigation = null;
    frameKey += 1;
    agentPresence.arm();
  }

  async function reviewLoaded(event: Event) {
    const frame = event.currentTarget as HTMLIFrameElement;
    if (frame !== publishedFrame || !frame.isConnected || disposed) return;
    // The first load of a mounted frame is its initial document: a request that
    // document posted before its own load finished still holds (a slow resource
    // only delays that load). Any LATER load of the same element means the frame
    // document was replaced, so the request read from the previous one is stale.
    if (frame !== loadedFrame) {
      loadedFrame = frame;
      frameLoads = 0;
    }
    const initialDocument = frameLoads === 0;
    frameLoads += 1;
    if (!initialDocument) {
      pendingNavigation = null;
      // A same-document rewrite also fires load. Preserve its private
      // channels only if this exact mount still answers on the old port.
      const load = frameLoads;
      const retained = await capture?.retained(frame);
      if (retained || loadedFrame !== frame || frameLoads !== load || !frame.isConnected || disposed) {
        if (retained && loadedFrame === frame && frameLoads === load && !disposed) void ensureNavigationFrame(frame, false);
        return;
      }
    }
    // A new document needs fresh ports. The list, rights and drafts belong
    // to the release, which only openRelease (or revoked access) can reset.
    if (!initialDocument || stopReview) {
      stopReview?.();
      stopReview = undefined;
      anchorSource = null;
      selectionFailed = false;
    }
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (disposed) return;
    void ensureNavigationFrame(frame, !initialDocument);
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
    // Stop the initial load or reload watchdog. Only the host knows when its
    // retry and subsequent bind have actually finished.
    agentPresence.reset();
    const close = connectReviewFrame(frame, access, (source) => {
      anchorSource = source;
      // Binding the block agent alone does not mean the selection script ran.
      if (source) agentPresence.arm();
      else agentPresence.failed();
    });
    if (!close) return agentPresence.failed();
    stopReview = close;
    startComments();
  }

  // Activation starts the listing. Only a subsequent navigation or remount
  // that reset review needs to start it again on load.
  let commentsStarted = false;
  function startComments() {
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (disposed || commentsStarted || !reading || !id || !access?.commentsEnabled) return;
    commentsStarted = true;
    const generation = reviewGeneration;
    const openComments = async () => {
      const turn = ++lastOpening;
      let listed: Promise<void> | undefined;
      const awaited = () => !disposed && generation === reviewGeneration && turn === lastOpening;
      expectComments(openComments);
      try {
        const context = await retryCommentRead(() => fetchCommentsContext(id, access.releaseId), awaited);
        if (!awaited()) return;
        if (context.releaseId === access.releaseId) {
          reviewAccess = { principal: context.principal, canComment: context.canComment, canModerate: context.canModerate === true, lifecycle: context.lifecycle === true };
          commentsClient = openReaderComments(id, access.releaseId, context, retryDrafts);
          followState = normalizeFollow(context.follow);
          if (followState || normalizeWrites(context.writes) !== null) {
            followPoll?.stop();
            followPoll = createReaderFollow({
              ask: async () => {
                const next = await fetchCommentsContext(id, access.releaseId);
                if (next.releaseId !== access.releaseId) throw new CommentsRequestError(503);
                const writes = normalizeWrites(next.writes);
                const follow = normalizeFollow(next.follow);
                // A follow dropped while the writes mark stands is a failed question, not a state.
                // With the sending off the server sends neither: the state is null and the icon goes.
                if (follow === null && writes !== null) throw new CommentsRequestError(503);
                return { follow, writes };
              },
              onFollow: (next) => {
                if (!awaited()) return;
                followState = next;
                if (next === null) followPoll?.stop();
              },
              onWrites: () => { if (awaited()) void reloadComments(); },
            }, { follow: followState, writes: normalizeWrites(context.writes) });
            followPoll.setOpen(panelOpen);
            followPoll.setVisible(document.visibilityState === 'visible');
          }
          commentsSettled = false;
          // The button waits for the end of the listing: a second click would start another one.
          listed = reloadComments();
        } else {
          // The context names another release, so no client will ever list;
          // the header settles on the plain name, not on loading forever.
          commentsSettled = true;
          commentsFailed = true;
          commentError = commentsLoadError(undefined);
          retryComments = openComments;
          commentsWait.end();
        }
        contextDone = true;
        await listed;
      } catch (cause) {
        if (!awaited()) return;
        contextDone = true;
        // No client will ever list for this release, so the header leaves the
        // loading name for the plain one; the error below stays the signal.
        commentsSettled = true;
        commentsFailed = true;
        // The published page stays usable, but a failed comments context must
        // say so instead of silently hiding threads and the composer (PR #53 B3).
        commentError = commentsLoadError(cause);
        commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
        if (cause instanceof CommentsRequestError && [401, 403, 404].includes(cause.status)) {
          comments = [];
          activeId = null;
        }
        retryComments = openComments;
        commentsWait.end();
      }
    };
    void openComments();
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
      if (disposed) return;
      openRelease(id, access);
      if (access.consentRequired) admit();
      else {
        handleMessage?.expectNonce();
        renew();
      }
    } catch (cause) {
      error = artifactId ? pageError(cause, readerError) : readerError;
    }
  }

  // Navigating to a page is the consent: the shell sends the same grant the
  // former « Autoriser la lecture » button sent. The server keeps every check
  // (verified session, same origin, read access, current release), so this
  // never opens a page the reader could not open with the button.
  function admit() {
    if (!gate?.consentRequired || account?.readOnly || saving || disposed) return;
    if (autoConsentUsed >= autoConsentAttempts) {
      consentFailed = true;
      return;
    }
    autoConsentUsed += 1;
    void submitConsent(true);
  }

  function consent() {
    return submitConsent(false);
  }

  async function submitConsent(automatic: boolean) {
    if (!gate || saving || disposed) return;
    saving = true;
    consentFailed = false;
    error = '';
    let retry = false;
    try {
      await grantPageConsent(gate.releaseId);
      if (disposed) return;
      gate.consentRequired = false;
      handleMessage?.expectNonce();
      renew();
    } catch (cause) {
      if (disposed) return;
      // A release refusal means the gate snapshot may be stale (republished
      // while the consent screen was open) or the store lagging: refresh the
      // gate so the next attempt uses the current release instead of looping
      // on the refused one.
      const code = requestCode(cause);
      if (artifactId && (code === 'release_not_visible' || code === 'release_mismatch')) {
        try {
          const access = await pages.readerGate();
          if (disposed) return;
          openRelease(artifactId, access);
          if (!access.consentRequired) {
            handleMessage?.expectNonce();
            renew();
            return;
          }
        } catch {
          if (disposed) return;
          /* Fall through to retry/refusal handling below. */
        }
      }
      if (automatic && autoConsentUsed < autoConsentAttempts && gate?.consentRequired && !account?.readOnly) {
        retry = true;
      } else {
        error = artifactId ? pageError(cause, 'Impossible d’enregistrer ton accord.') : 'Reader consent could not be saved.';
        consentFailed = true;
      }
    } finally {
      saving = false;
    }
    // Retry automatically only within the per-page-open cap.
    if (retry) admit();
  }
</script>

<svelte:head>
  {#if reading && artifactId}
    <link rel="icon" href={'/api/artifacts_favicon?' + new URLSearchParams({ pageId: artifactId })}>
  {/if}
</svelte:head>

<main class="reader" class:agent-missing={agentBannerShown} class:navigation-pending={pendingNavigation !== null} lang={artifactId ? undefined : 'en'} data-reader-state={readerState}>
  {#if error}<Alert class="reader-error" tone="error" title={error} />{/if}
  {#if gate?.consentRequired}
    <!-- No consent screen: the grant is sent on open (admit). Only a read-only
      account, which cannot record a grant, or a failed grant shows anything. -->
    {#if account?.readOnly}
      <section class="reader-consent">
        <p>{$translate('La lecture de cette version nécessite un accord déjà enregistré.', 'An existing consent is required to read this version.')}</p>
      </section>
    {:else if consentFailed && !saving}
      <section class="reader-consent">
        <Button onclick={consent}>{artifactId ? $translate('Autoriser la lecture', 'Allow reader') : 'Allow reader'}</Button>
      </section>
    {/if}
  {:else if gate}
    {#key handshake}
      <iframe bind:this={bridge} title={artifactId ? 'Connexion au lecteur' : 'Reader bridge'} src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden onerror={(event) => { if (event.currentTarget === bridge) handleMessage?.failLoad(); }}></iframe>
    {/key}
    {#if reading}
      {@const { targetOrigin } = gate}
      {#if agentMissing && gate?.commentsEnabled && !agentBannerDismissed}
        <!-- The parent can detect silence but cannot diagnose a failed download. -->
        <div class="reader-agent-missing"><Notification title={$translate('La sélection est indisponible sur cette page.', 'Selection is unavailable on this page.')} dismissible dismissLabel={$translate('Fermer', 'Close')} onDismiss={dismissAgentBanner}>
          {#snippet actions()}
            <Button variant="secondary" onclick={reloadPublishedFrame}>{$translate('Recharger', 'Reload')}</Button>
          {/snippet}
        </Notification></div>
      {/if}
      {#if pendingNavigation}
        {@const { request, url, losesText } = pendingNavigation}
        <!-- Shell-owned question: it names the page or the site, or the text
          that would be lost, and nothing opens until the reader accepts it. -->
        <div class="reader-navigation" bind:this={navigationNotice}><Notification title={losesText
          ? $translate('Votre texte non envoyé sera perdu. Ouvrir l’autre page ?', 'Your unsent text will be lost. Open the other page?')
          : request ? $translate('Ouvrir la page ' + request.artifactId + ' ?', 'Open page ' + request.artifactId + '?')
          : $translate('Ouvrir ' + new URL(url!).host + ' ?', 'Open ' + new URL(url!).host + '?')}>
          {#snippet actions()}
            <DialogActions onaccept={confirmNavigation} ondismiss={cancelNavigation} />
          {/snippet}
        </Notification></div>
      {/if}
      {#snippet frame()}
        <!-- One source per mount, untracked: the fragment is read at creation
          and never rewritten — a rewrite pushes a joint history entry. -->
        {#key frameKey}
          <iframe bind:this={publishedFrame} class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={untrack(() => publishedFrameUrl(targetOrigin, location.hash, standalone))} {sandbox} allow="clipboard-write" referrerpolicy="no-referrer" onload={reviewLoaded}></iframe>
        {/key}
      {/snippet}
      {#if gate.commentsEnabled}
        {#if commentError}
          <Alert class="reader-error" tone="error" title={commentError}>
            {#snippet actions()}
              {#if commentErrorSignIn}
                <Button size="sm" onclick={() => location.assign(artifactId ? loginUrl() : '/_session/start')}>
                  {$translate('Se reconnecter', 'Sign in again')}
                </Button>
              {:else}
                <Button size="sm" disabled={commentsRetrying} onclick={tryCommentsAgain}>{$translate('Réessayer', 'Try again')}</Button>
              {/if}
            {/snippet}
          </Alert>
        {/if}
        {#snippet readerComposer(context: CommentLayerComposerContext)}
          <CommentComposer bind:this={composer}
            {labels} author={currentUser}
            quotePreview={readerAnchorLabel(context.anchor)}
            anchorError={context.error}
            autofocus trapFocus
            onSubmit={context.submit} onCancel={context.cancel} />
        {/snippet}
        {@const pageId = gate.artifactId ?? artifactId ?? ''}
        {@const version = gate.releaseId}
        <ReviewCapture bind:this={capture} frame={publishedFrame} origin={targetOrigin} source={layerSource}
          {drafts} {keptDraftVersion} retries={retryDrafts} bind:parked bind:orphans bind:focusKey {writing}
          {comments} author={currentUser} canWrite={canWrite && reviewMode === 'review'} {pageId} post={createComment} {panelOpen} bind:activeId
          follow={followState} {setFollowStopped}
          {closePanel} {rememberPin} {startLegacyCapture} {pageOnly} onReady={() => { selectionFailed = false; agentPresence.noteHandshake(); }}>
          {#snippet children(source,overlay)}
            {#snippet reviewedFrame()}
              {@render frame()}
              {@render overlay()}
            {/snippet}
            <CommentLayer bind:this={layer} class="review-layer" mode={reviewMode} frame={reviewedFrame}
              anchorSource={source} {comments} {labels} target={{ kind: 'artifact', id: pageId }} artifactVersion={version}
              {currentUser} formatAnchorLabel={readerAnchorLabel}
              canComment={canWrite} activeThreadId={activeId} panelOpen={panelOpen && panelReady && !capture?.drafting()} composer={readerComposer}
              onPanelClose={closePanel}
              onSelect={(threadId) => { if (writing) return; activeId = threadId; if (threadId) panelOpen = true; }}
              onCreate={canWrite ? createComment : undefined} onReply={canWrite ? replyComment : undefined}
              {canModerate} onEditComment={canLifecycle ? editComment : undefined}
              onDeleteComment={canLifecycle || canModerate ? deleteComment : undefined}
              onResolve={canLifecycle ? closeThread : undefined} onReopen={canLifecycle ? reopenThread : undefined} />
          {/snippet}
        </ReviewCapture>
      {:else}
        {@render frame()}
      {/if}
    {/if}
  {/if}
</main>
