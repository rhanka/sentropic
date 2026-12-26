import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { embeddedTools } from '../mcp-central-descriptor.js';
import { centralMcpMarkerPath, centralStateDirectory, readCentralClientMarker, parseCentralMcpEndpoint } from '../mcp-central-discovery.js';
import { authenticatedHttpRequest, readAuthenticationKey } from './authenticated-http.js';
import { FrameVerifier } from './authentication.js';
import { currentIdentity, ownerLiveness, centralMcpPing } from './admission.js';
import { RequestMappings, nonAdmissionMatches } from './request-mappings.js';
import { CatalogueView, describeCatalogue, checkCatalogue } from './catalogue.js';
import { generationEnded } from './generation-end.js';
import { EvidenceAcceptances, shimAcceptanceRecorded } from './evidence.js';
import { shimEvidenceOptions } from './shim-evidence.js';
import { installationForEntry } from './selection.js';
// PORT-EDGE: inject (P8b)
import { tryGetH2aEntrypointPath } from '../../inject-ports.js';
import { join } from 'node:path';
import { readState } from './state.js';
import { digest } from './wire.js';
import { announcedShimVersion, shimBuildInfo } from './shim-build.js';
import { requestWithRetry, transientFetchError } from './request-retry.js';
import { comparePluginAndCentralVersions } from '../mcp-version-alignment.js';

const PROTOCOLS = ['2025-06-18', '2024-11-05'];
export const SHIM_HANDSHAKE_TIMEOUT_MS = 1_500;
// Second-chance initialize, sent only to a central proved alive (ping) or
// just ensured. A starved successor (twenty conductors re-attaching at once
// after a handover or restart) can need several seconds; re-sending with the
// first 1.5 s budget abandoned each server-side activation and fed the load.
export const SHIM_HANDSHAKE_RETRY_TIMEOUT_MS = 10_000;
export const MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS = 3;
const isHandshakeFailoverError = error => {
  if (!error) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (['challenge_connection_lost', 'socket hang up'].includes(error.message)) return true;
  let cur = error;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    if (typeof cur.code === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(cur.code)) return true;
    cur = cur.cause;
  }
  return false;
};
const rpc = value => value && value.jsonrpc === '2.0' && !Array.isArray(value);
// Review fix (PR #1217 MAJOR 1): only a genuine ADMISSION/BINDING refusal the
// central answered latches admission='refused'. Transient storm errors
// (attachment_exists_resume_required, attachment_capacity,
// mutation_lock_unavailable, HTTP 503) are retryable — latching them would
// permanently close the registry catalogue for the process lifetime.
const ADMISSION_REFUSAL_PREFIXES = ['missing_binding', 'integrity_mismatch', 'missing_lock', 'invalid_entry',
  'invalid_parameters', 'unsupported_host', 'incompatible_version', 'duplicate_entry'];
const isAdmissionRefusal = error => typeof error === 'string' &&
  ADMISSION_REFUSAL_PREFIXES.some(prefix => error === prefix || error.startsWith(`${prefix}:`) || error.startsWith(`${prefix} `));
function messages(text, type) {
  if (!text.trim()) return [];
  const chunks = type?.includes('text/event-stream') ? text.split(/\r?\n\r?\n/).flatMap(event => {
    const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    return data ? [data] : [];
  }) : [text];
  return chunks.flatMap(chunk => { const value = JSON.parse(chunk); return (Array.isArray(value) ? value : [value]).filter(rpc); });
}

// Discovery stays at this boundary; a registry-backed resolver can replace it
// without changing correlation, provenance or business ownership.
export async function bridgeCentralMcpStdio(options) {
  const markerPath = centralMcpMarkerPath(options), attachmentId = options.attachment?.id ?? randomUUID();
  const mappings = new RequestMappings();
  const clock = options.clock ?? { now: () => Date.now(), setInterval, clearInterval };
  const ensure = options.attachOnly ? undefined : options.ensure;
  let startup = options.startup;
  // The ADMITTED catalogue is what a generation proves; it replaces the local
  // one only once admitted. Serving the admitted list before that would expose
  // memory tools that could still be refused (or never be reached). Local tools
  // stay listed throughout: a downstream host that cannot list anything pins
  // the session to a dead server.
  const admitted = options.registryTools ? new CatalogueView(describeCatalogue(options.registryTools)) : undefined;
  const localNames = new Set(embeddedTools.map(tool => tool.name));
  const localTools = (options.registryTools ?? []).filter(tool => localNames.has(tool.name));
  // Until admission, registry tools are NOT visible: a request that cannot be
  // admitted must never be advertised. Local tools stay listed throughout.
  const view = new CatalogueView(describeCatalogue(options.registryTools ? localTools : embeddedTools));
  const warnedVersionPairs = new Set(options.warnedVersionPair ? [options.warnedVersionPair] : []);
  const effectivePluginVersion = () => {
    const raw = options.pluginVersion ?? process.env.H2A_PLUGIN_VERSION;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
  };
  const checkCentralPluginAlignment = (marker) => {
    const pluginVer = effectivePluginVersion();
    if (!pluginVer && !marker) return;
    const versionCheck = comparePluginAndCentralVersions(pluginVer ?? '', marker?.packageVersion ?? '', {
      centralMarker: marker
    });
    if (versionCheck.status === 'refuse') {
      try {
        (options.stderr ?? process.stderr).write(`${versionCheck.message}\n`);
      } catch {
        /* ignore */
      }
      throw Object.assign(new Error(versionCheck.message), { code: versionCheck.code ?? 'incompatible_version' });
    }
    if (versionCheck.status === 'warn') {
      const pairKey = `${pluginVer}=>${marker.packageVersion}`;
      if (!warnedVersionPairs.has(pairKey)) {
        warnedVersionPairs.add(pairKey);
        try {
          (options.stderr ?? process.stderr).write(`${versionCheck.message}\n`);
        } catch {
          /* ignore */
        }
      }
    }
  };
  // A downstream host connects ONCE per session and caches a failed MCP
  // handshake for ~15 minutes ("Skipping connection (recent failure cached)"),
  // so failing initialize during a central outage pinned the whole session to a
  // dead server even after the central returned. The handshake is LOCAL, and it
  // keeps its answer until a generation PROVES or REFUSES the catalogue:
  //   pending  — no generation proven yet (outage): the local catalogue serves;
  //   admitted — a generation proved the catalogue: registry tools serve, and
  //              the host is told once (tools/list_changed);
  //   refused  — a reachable central refused admittance (missing binding, lock
  //              mismatch): the handshake fails and memory is never listed.
  let admission = options.registryTools ? 'pending' : 'admitted';

  const buildInfo = shimBuildInfo();
  const acceptances = new EvidenceAcceptances(), owners = new Set();
  const retireOwners = () => {
    for (const owner of owners) if (owner !== current && ![...mappings.requests.values()].some(e => e.owner === owner)) {
      owner.events?.abort(); owners.delete(owner);
    }
  };
  const controller = new AbortController(), work = new Set();
  let current, pendingOwner, connecting, initialized, answered = false, stopped = false, writer = Promise.resolve(), queued = 0;
  let viewOrigin = { generation: null, buildId: buildInfo.buildId, profileId: `linux-${process.arch}-node${process.versions.node.split('.')[0]}` };
  const lazy = Boolean(options.attachment?.lazy) && !options.registryTools && !startup;
  let transportState = lazy ? 'LAZY' : 'CONNECTING', buffer = '', discarding = false, eventOwner;
  let leasing = false, nextRecovery = 0, failures = 0, recoveryStarted, healthySince, unavailableReason = 'central_unavailable';
  let relaunch = { generation: null, attempts: 0, dead: false };
  // Set when the previous generation ended (or died) and the successor is the
  // same unmanaged installation prefix: its catalogue is adopted as served.
  let adoptSuccessorCatalogue = false;
  const recover = observed => {
    // Classify the replacement before arming recovery's first backoff. A
    // transient discovery failure cannot erase an already observed v1 owner.
    try {
      const marker = observed ?? readCentralClientMarker(markerPath);
      if (marker.schemaVersion !== 2 || marker.protocol !== 2) unavailableReason = 'legacy_requires_cold_upgrade';
    } catch { /* Missing or invalid discovery is not evidence of a v2 recovery. */ }
    // Loss is the first recovery event, even before connect() has failed.
    // Both supervision and downstream demand must leave the first backoff
    // interval available to an externally restarted central before autostart.
    if (transportState === 'READY') {
      healthySince = undefined; recoveryStarted ??= clock.now();
      nextRecovery = Math.max(nextRecovery, clock.now() + 1000 * (0.5 + Math.random() / 2));
    }
    transportState = 'RECOVERING';
  };
  const decoder = new StringDecoder('utf8');
  const track = promise => { work.add(promise); void promise.catch(() => {}).finally(() => work.delete(promise)); return promise; };
  const write = value => {
    if (stopped) return;
    let line = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(line) > 1024 * 1024) {
      if (value.id === undefined) return;
      line = JSON.stringify({ jsonrpc: '2.0', id: value.id, error: { code: -32011, message: 'response_too_large' } }) + '\n';
    }
    const size = Buffer.byteLength(line);
    if (queued + size > 8 * 1024 * 1024) { stop(); return; }
    queued += size;
    writer = writer.then(() => new Promise((resolve, reject) => options.stdout.write(line, e => e ? reject(e) : resolve())))
      .finally(() => { queued -= size; });
    void writer.catch(stop);
  };
  const error = (id, code, message = code, retrySafe = false) => write({ jsonrpc: '2.0', id,
    error: { code: -32011, message, data: { code, retrySafe } } });
  const request = (owner, path, init = {}) => authenticatedHttpRequest(markerPath, owner.marker,
    new URL(path, owner.marker.endpoint), { ...init, attachmentId, transportEpoch: owner.transportEpoch,
      notificationVerifier: owner.verifier, signal: init.signal ?? AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]) });
  const headers = owner => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'x-h2a-workspace': encodeURIComponent(options.workspaceRoot ?? process.cwd()),
    'x-h2a-attachment-id': attachmentId, 'x-h2a-transport-epoch': String(owner.transportEpoch),
    ...(buildInfo.packageVersion ? { 'x-h2a-bridge-version': buildInfo.packageVersion } : {}),
    ...(options.attachment ? { 'x-h2a-attachment': Buffer.from(JSON.stringify(options.attachment)).toString('base64url') } : {}),
    ...(owner.sessionId ? { 'mcp-session-id': owner.sessionId } : {}) });
  const post = async (owner, message, signal, binding) => {
    const response = await request(owner, owner.marker.endpoint, { method: 'POST', headers: headers(owner),
      body: JSON.stringify(message), signal, requestUid: binding?.requestUid, requestNonce: binding?.requestNonce });
    if (!response.ok) {
      const e = new Error(`central MCP HTTP ${response.status}`);
      e.refusal = await response.json();
      if (response.reachedCentral) e.reachedCentral = true;
      throw e;
    }
    return { response, frames: response.status === 202 || response.status === 204 ? [] : messages(await response.text(), response.headers.get('content-type')) };
  };
  const probeExpectedInstance = async owner => {
    if (!options.attachment || options.attachment.expectedInstance !== undefined) return;
    const response = await request(owner, `/_h2a-central/shim/${attachmentId}/status`, { headers: headers(owner) });
    if (!response.ok) return;
    const status = await response.json();
    if (status.attachmentId !== attachmentId || status.generation !== owner.generation || status.transportEpoch !== owner.transportEpoch ||
        typeof status.expectedInstance !== 'string' || !status.expectedInstance) throw new Error('attachment_status_mismatch');
    if (status.expectedInstance !== 'identity_disabled') options.attachment.expectedInstance = status.expectedInstance;
  };
  const requestTransportResume = async owner => {
    // A lost reply may follow a committed epoch change. Reuse the exact
    // request even if an identity or notification arrived in the meantime.
    owner.resumeRequest ??= JSON.stringify({
      schemaVersion: 1, attachmentId, expectedGeneration: owner.generation, expectedTransportEpoch: owner.transportEpoch,
      resumeAttemptId: randomUUID(), expectedInstance: options.attachment?.expectedInstance ?? 'identity_disabled',
      lastAcceptedNotificationSequence: owner.lastAcceptedNotificationSequence ?? 0
    });
    const response = await request(owner, '/_h2a-central/resume', { method: 'POST', headers: headers(owner), body: owner.resumeRequest });
    if (response.status === 409 && (await response.json())?.error === 'resume_expectation_mismatch') {
      // This refusal precedes the epoch change. A subsequent status probe
      // can learn the expected instance before starting a fresh attempt.
      owner.resumeRequest = undefined;
    }
    return response;
  };
  // The upstream catalogue proves each tool contract on the current
  // generation. Under load the fetch can time out (a fresh successor after a
  // generation swap is the common case); a single lost fetch used to leave
  // `view.upstream` empty for the whole session, so every tools/call answered
  // tool_unavailable_on_generation until the next reconnect. The fetch now
  // retries within bounded budgets, and a missing upstream is re-established
  // on demand (dispatch) and by supervision.
  const fetchCatalogue = owner => {
    const perform = () => requestWithRetry(budget => request(owner, '/_h2a-central/catalogue',
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]) }), { stopSignal: controller.signal });
    return options.fetchCatalogue ? options.fetchCatalogue(owner, perform) : perform();
  };
  let catalogueRefresh;
  const ensureCatalogue = owner => {
    if (view.upstream) return Promise.resolve();
    if (catalogueRefresh?.owner === owner) return catalogueRefresh.promise;
    const promise = refreshCatalogue(owner).finally(() => { if (catalogueRefresh?.promise === promise) catalogueRefresh = undefined; });
    catalogueRefresh = { owner, promise };
    return promise;
  };
  const admitCatalogue = () => {
    if (admitted && admission === 'pending' && view.upstream?.contractDigest === admitted.served.contractDigest) {
      admission = 'admitted';
      view.adopt(admitted.served);
      write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  };
  const refreshCatalogue = async owner => {
    // Until this generation/revision is complete, no individual upstream tool
    // contract is demonstrated. Keep the served list, close tool dispatch.
    view.upstream = undefined;
    const response = await fetchCatalogue(owner);
    if (!response.ok) { view.state = 'DEGRADED_CATALOGUE'; return; }
    const next = await response.json(), before = view.served.descriptorDigest;
    if (!Number.isSafeInteger(next.revision) || next.revision < 1) throw new Error('catalogue_revision_invalid');
    const adopted = adoptSuccessorCatalogue && !options.registryTools && view.adopt(next);
    adoptSuccessorCatalogue = false;
    if (adopted || view.install(next)) viewOrigin = { ...viewOrigin, generation: owner.marker.generation, buildId: owner.marker.buildId };
    if (view.served.descriptorDigest !== before) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    admitCatalogue();
  };
  const finishAcceptance = async owner => {
    const { offer, receipt } = owner.pendingAcceptance;
    const recorded = () => shimAcceptanceRecorded(owner.marker, readAuthenticationKey(markerPath, owner.marker), receipt);
    if (!recorded()) {
      // The ack POST is idempotent (recorded() re-checks every attempt): a
      // starved central may abort the first attempt without losing the
      // acceptance. Non-transient failures still throw immediately.
      const ack = await requestWithRetry(budget => request(owner, `/_h2a-central/shim/${attachmentId}/ack`,
        { method: 'POST', headers: headers(owner), body: JSON.stringify(receipt),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]) }), { stopSignal: controller.signal });
      if (!ack.ok || digest(await ack.json()) !== digest(receipt) || !recorded()) throw new Error('shim_ack_invalid');
    }
    owner.acceptedProofDigest = receipt.proofDigest; owner.pendingAcceptance = undefined;
    if (receipt.mode === 'handover') owner.transfer = { offer, receipt };
    else {
      const before = view.served.descriptorDigest;
      view.install(offer.descriptor, receipt); viewOrigin = { ...viewOrigin, generation: owner.marker.generation, buildId: owner.marker.buildId };
      if (view.served.descriptorDigest !== before) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  };
  const pollOffer = async owner => {
    if (!options.attachment || !owner.registration) return;
    if (owner.pendingAcceptance) { await finishAcceptance(owner); return; }
    // Same bounded retry as the ack: the offer GET costs up to ~1.8s under
    // contention against a 2s blanket budget, so one slow answer must not
    // drop the whole acceptance. HTTP-status failures still throw as before.
    const response = await requestWithRetry(budget => request(owner, `/_h2a-central/shim/${attachmentId}/offer`,
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]) }), { stopSignal: controller.signal });
    if (!response.ok) throw new Error('shim_offer_unavailable');
    const value = await response.json(), offer = value.offer;
    if (!offer || owner.acceptedProofDigest === digest(offer.proof)) return;
    const sourceView = { ...viewOrigin, descriptorDigest: view.served.descriptorDigest, contractDigest: view.served.contractDigest };
    // PORT-EDGE: inject (P8b): unregistered degrades to "no installation".
    const ownEntryPath = tryGetH2aEntrypointPath();
    const evidenceOptions = shimEvidenceOptions(offer, { marker: owner.marker, markerPath,
      rootKey: readAuthenticationKey(markerPath, owner.marker), installation: ownEntryPath ? installationForEntry(ownEntryPath) : undefined,
      sourceView, attachmentId, inventoryRevision: value.inventoryRevision, challengeNonce: owner.registration.challengeNonce });
    const receipt = acceptances.accept(offer.proof, evidenceOptions);
    owner.pendingAcceptance = { offer, receipt }; await finishAcceptance(owner);
  };
  const receive = async (message, owner) => {
    if (message.method && message.id !== undefined) {
      await post(owner, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Server requests were not negotiated' } }); return;
    }
    if (message.id !== undefined || !message.method) return;
    const sequence = message.params?._meta?.h2aNotificationSequence;
    if (Number.isSafeInteger(sequence)) {
      if (sequence <= (owner.lastAcceptedNotificationSequence ?? 0)) return;
      owner.lastAcceptedNotificationSequence = sequence;
    }
    if (message.method === 'notifications/progress') {
      const translated = mappings.progress(message.params?.progressToken, owner);
      if (translated) write({ ...message, params: { ...message.params, ...translated } });
    } else if (message.method === 'notifications/tools/list_changed') await refreshCatalogue(owner);
    else if (owner === current) write(message);
  };
  const notifications = owner => {
    if (eventOwner === owner || stopped) return;
    eventOwner = owner; owner.events = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner.events.signal]);
    track((async () => {
      const response = await request(owner, owner.marker.endpoint, { headers: { ...headers(owner), accept: 'text/event-stream' }, signal });
      if (!response.ok) throw new Error('notification_stream_unavailable');
      let bytes = ''; const decode = new StringDecoder('utf8');
      for await (const chunk of response.body) {
        bytes += decode.write(Buffer.from(chunk));
        if (Buffer.byteLength(bytes) > 4 * 1024 * 1024) throw new Error('notification_budget');
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(bytes))) {
          const event = bytes.slice(0, boundary.index); bytes = bytes.slice(boundary.index + boundary[0].length);
          for (const message of messages(event + '\n\n', 'text/event-stream')) await receive(message, owner);
        }
      }
    })().then(() => { if (!signal.aborted && current === owner && owner.registration) recover(); })
      .catch(() => { if (!signal.aborted && current === owner) recover(); })
      .finally(() => { if (eventOwner === owner) eventOwner = undefined; }));
  };
  const checkAttachPause = (marker) => {
    if (!options.attachOnly || (marker && ownerLiveness(marker, currentIdentity()) !== 'dead')) return;
    const directory = marker?.stateDirectory ?? centralStateDirectory(options);
    try {
      if (readState(join(directory, 'operator-stop.json'), 'pause')?.value.paused) throw new Error('deferred_paused');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  const checkDeadOwnerRelaunch = (marker, identity) => {
    relaunch.dead = true;
    if (readState(join(marker.stateDirectory, 'operator-stop.json'), 'pause')?.value.paused) throw new Error('deferred_paused');
    const reservation = readState(join(marker.stateDirectory, 'startup-reservation.json'), 'startupReservation')?.value;
    if (reservation && ['RESERVED', 'STARTING'].includes(reservation.state) &&
        ownerLiveness({ processIdentity: reservation.candidateIdentity ?? reservation.starterIdentity }, identity) === 'alive') {
      throw new Error('startup_reserved');
    }
    if (relaunch.attempts >= MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS) throw new Error('dead_owner_relaunch_exhausted');
  };
  const ensureReplacement = async () => {
    if (relaunch.attempts >= MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS) throw new Error('dead_owner_relaunch_exhausted');
    relaunch.attempts++;
    try { await ensure(); } catch (error) {
      if (error?.message === 'central_start_in_progress') relaunch.attempts--;
      throw error;
    }
  };
  const connect = () => {
    if (!connecting) healthySince = undefined;
    connecting ??= (async () => {
      if (startup) {
        await startup();
        if (stopped) throw new Error('cancelled');
      }
      let marker;
      try { marker = readCentralClientMarker(markerPath); }
      catch (e) {
        if (e.code !== 'ENOENT') throw e;
        checkAttachPause();
        if (startup || !ensure) throw e;
        await ensure();
        marker = readCentralClientMarker(markerPath);
      }
      if (marker.schemaVersion !== 2 || marker.protocol !== 2) throw new Error('legacy_requires_cold_upgrade');
      if ((startup || options.attachOnly) && options.attachment && marker.root !== options.attachment.root) throw new Error('central_root_mismatch');
      checkAttachPause(marker);
      checkCentralPluginAlignment(marker);
      if (options.endpoint && !current && marker.endpoint !== parseCentralMcpEndpoint(options.endpoint)) throw new Error('central MCP marker does not match requested endpoint');
      if (relaunch.generation !== marker.generation) relaunch = { generation: marker.generation, attempts: 0, dead: false };
      // A crashed owner (an OOM kill) leaves its marker behind: its process is
      // gone and nothing answers at the endpoint, so neither a resume nor a
      // retained initialize can ever succeed. The first bridge that proves
      // both asks ensure() for a successor. An operator pause and any active
      // startup reservation refuse ensure() before pinging; failed relaunches
      // are capped per dead generation before falling back to a passive 30 s
      // watch of marker.json.
      if (!startup && [current, pendingOwner].some(owner => owner?.generation === marker.generation) && typeof ensure === 'function') {
        const identity = currentIdentity();
        if (ownerLiveness(marker, identity) === 'dead') {
          checkDeadOwnerRelaunch(marker, identity);
          if ((await centralMcpPing(marker.endpoint, 500).catch(() => ({ kind: 'ambiguous' }))).kind !== 'generation') {
            await ensureReplacement();
            marker = readCentralClientMarker(markerPath);
            if (marker.schemaVersion !== 2 || marker.protocol !== 2) throw new Error('legacy_requires_cold_upgrade');
            checkCentralPluginAlignment(marker);
            if (relaunch.generation !== marker.generation) relaunch = { generation: marker.generation, attempts: 0, dead: false };
          }
        }
      }
      if (current?.pendingAcceptance) await finishAcceptance(current);
      if (!current && pendingOwner && pendingOwner.generation !== marker.generation && ownerLiveness(pendingOwner.marker, currentIdentity()) !== 'dead' &&
          !generationEnded(pendingOwner.marker, readAuthenticationKey(markerPath, pendingOwner.marker))) throw new Error('live_transfer_acceptance_required');
      if (current && current.marker.generation !== marker.generation && current.transfer) {
        const { offer, receipt } = current.transfer;
        if (receipt.mode !== 'handover' || digest(marker) !== digest(offer.targetPublication)) throw new Error('transfer_publication_mismatch');
        const control = readState(join(current.marker.stateDirectory, 'component-control.json'), 'componentControl')?.value;
        const tx = control?.activeTransaction && readState(join(current.marker.stateDirectory, control.activeTransaction), 'componentTransaction')?.value;
        if (!tx || !['PUBLISHED', 'RETIRED'].includes(tx.state) || tx.handoverId !== receipt.authorization.handoverId ||
            tx.transactionEpoch !== receipt.authorization.transactionEpoch) throw new Error('transfer_source_not_published');
        const owner = { marker, generation: marker.generation, attachmentId, transportEpoch: current.transportEpoch + 1,
          protocolVersion: initialized.protocolVersion,
          verifier: new FrameVerifier(marker, readAuthenticationKey(markerPath, marker)) };
        if (!offer.descriptor.protocolVersions.includes(owner.protocolVersion)) throw new Error('transfer_protocol_mismatch');
        const response = await request(owner, '/_h2a-central/attach-transfer', { method: 'POST', headers: headers(owner), body: JSON.stringify({
          attachmentId, expectedGeneration: marker.generation, expectedTransportEpoch: current.transportEpoch,
          handoverId: tx.handoverId, transactionEpoch: tx.transactionEpoch, proofId: receipt.proofId, proofDigest: receipt.proofDigest,
          checkpointReferences: tx.checkpointReferences, expectedInstance: options.attachment?.expectedInstance ?? 'identity_disabled',
          attemptId: current.transferAttemptId ??= randomUUID(), context: options.attachment }) });
        if (!response.ok) throw new Error('attach_transfer_refused');
        const result = await response.json();
        if (result.attachmentId !== attachmentId || result.generation !== marker.generation || result.transportEpoch !== owner.transportEpoch ||
            result.proofDigest !== receipt.proofDigest || !result.sessionId) throw new Error('attach_transfer_mismatch');
        owner.sessionId = result.sessionId;
        const catalogueResponse = await request(owner, '/_h2a-central/catalogue');
        if (!catalogueResponse.ok) throw new Error('transfer_catalogue_unavailable');
        const catalogue = await catalogueResponse.json(); checkCatalogue(catalogue);
        if (catalogue.revision !== offer.catalogueRevision || catalogue.descriptorDigest !== receipt.targetDescriptorDigest) throw new Error('transfer_catalogue_mismatch');
        owners.add(owner); current = owner;
        const before = view.served.descriptorDigest;
        view.install(offer.descriptor, receipt); viewOrigin = { ...viewOrigin, generation: marker.generation, buildId: marker.buildId };
        if (view.served.descriptorDigest !== before) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        transportState = 'READY'; notifications(owner); retireOwners(); return owner;
      }
      if (current && current.marker.generation !== marker.generation && ownerLiveness(current.marker, currentIdentity()) !== 'dead' &&
          !generationEnded(current.marker, readAuthenticationKey(markerPath, current.marker))) throw new Error('live_transfer_acceptance_required');
      if (current && current.marker.generation === marker.generation) {
        if (!current.resumeRequest) await probeExpectedInstance(current);
        const response = await requestTransportResume(current);
        if (!response.ok) throw new Error('transport_resume_refused');
        const result = await response.json();
        if (result.attachmentId !== attachmentId || result.generation !== marker.generation || result.transportEpoch !== current.transportEpoch + 1 || !result.sessionId) throw new Error('transport_resume_mismatch');
        current.events?.abort();
        const previous = current;
        current = { ...current, sessionId: result.sessionId, transportEpoch: result.transportEpoch, resumeRequest: undefined };
        owners.add(current);
        mappings.resumeNotifications(previous, current);
        for (const notification of result.notifications ?? []) await receive(notification, current);
        // Work admitted under the previous transport keeps its exact owner.
        if (![...mappings.requests.values()].some(e => e.owner === previous)) { owners.delete(previous); previous.events?.abort(); }
        if (result.notificationGap) write({ jsonrpc: '2.0', method: 'notifications/h2a/session_state_gap', params: { reason: 'notification_gap' } });
      } else {
        let owner = pendingOwner?.generation === marker.generation ? pendingOwner : { marker, generation: marker.generation, sessionId: undefined, attachmentId, transportEpoch: 1,
          verifier: new FrameVerifier(marker, readAuthenticationKey(markerPath, marker)) };
        if (options.attachment && (current || (pendingOwner && pendingOwner.generation !== marker.generation))) options.attachment.resume = true;
        pendingOwner = owner;
        // Retain the acknowledged initialize when only the following notification loses its reply.
        if (!owner.sessionId) {
          const id = mappings.nextId();
          const initializeMessage = { jsonrpc: '2.0', id, method: 'initialize', params: {
            protocolVersion: initialized.protocolVersion, capabilities: {}, clientInfo: { name: 'h2a-central-shim', version: '3' } } };
          let handshake, handshakeId = id;
          try {
            handshake = await post(
              owner,
              initializeMessage,
              AbortSignal.any([controller.signal, AbortSignal.timeout(SHIM_HANDSHAKE_TIMEOUT_MS)])
            );
          } catch (handshakeError) {
            if (controller.signal.aborted) throw handshakeError;
            const resumeRequired = handshakeError.refusal?.error === 'attachment_exists_resume_required';
            let centralHealthy = !isHandshakeFailoverError(handshakeError);
            if (!centralHealthy) {
              const ping = await centralMcpPing(owner.marker.endpoint, 500).catch(() => ({ kind: 'ambiguous' }));
              centralHealthy = ping.kind === 'generation' && ping.generation === owner.generation;
              // A burst of reattachments can delay both initialize and ping on
              // a published successor. Give that generation its longer handshake
              // attempt before letting a reconnect start an eviction probe.
              if (!centralHealthy && !owner.longHandshakeAttempted && current && current.generation !== owner.generation &&
                  current.marker.prefixId === owner.marker.prefixId && current.marker.handoverCapabilities?.managedImage === false &&
                  owner.marker.handoverCapabilities?.managedImage === false && owner.marker.state === 'ready' &&
                  ownerLiveness(owner.marker, currentIdentity()) === 'alive') {
                centralHealthy = true;
              }
            }
            if (!centralHealthy) checkAttachPause(owner.marker);
            if (centralHealthy) {
              // A lost initialize reply may already own a logical activation. Ask
              // for that attachment before retrying this idempotent handshake.
              if (options.attachment) {
                if (!owner.resumeRequest) {
                  try { await probeExpectedInstance(owner); } catch { /* Unsupported status does not grant a resume or a new activation. */ }
                }
                const resumed = await requestTransportResume(owner);
                if (resumed.ok) {
                  const result = await resumed.json();
                  if (result.attachmentId === attachmentId && result.generation === marker.generation && result.transportEpoch === owner.transportEpoch + 1 &&
                      result.sessionId && PROTOCOLS.includes(result.protocolVersion)) {
                    owner.transportEpoch = result.transportEpoch;
                    owner.resumeRequest = undefined;
                    handshake = { response: { headers: { get: name => name === 'mcp-session-id' ? result.sessionId : null } },
                      frames: [{ jsonrpc: '2.0', id: handshakeId, result: { protocolVersion: result.protocolVersion } }] };
                  }
                }
              }
              if (!handshake) {
                if (resumeRequired) throw handshakeError;
                handshakeId = mappings.nextId();
                owner.longHandshakeAttempted = true;
                handshake = await post(
                  owner,
                  { ...initializeMessage, id: handshakeId },
                  AbortSignal.any([controller.signal, AbortSignal.timeout(SHIM_HANDSHAKE_RETRY_TIMEOUT_MS)])
                );
              }
            } else if (!startup && typeof ensure === 'function') {
              // Central is unresponsive or dead. Outside live-transfer PUBLISHED/RETIRED,
              // invoke ensure() (which runs preclaim probe + eviction + successor launch),
              // re-read marker.json, and retry initialize against the new generation.
              let liveTransferPublishedOrRetired = false;
              try {
                const control = readState(join(owner.marker.stateDirectory, 'component-control.json'), 'componentControl')?.value;
                const tx = control?.activeTransaction
                  ? readState(join(owner.marker.stateDirectory, control.activeTransaction), 'componentTransaction')?.value
                  : undefined;
                if (tx && tx.mode === 'live-transfer' && ['PUBLISHED', 'RETIRED'].includes(tx.state)) {
                  liveTransferPublishedOrRetired = true;
                }
              } catch { /* ignore unreadable control */ }
              if (liveTransferPublishedOrRetired) throw handshakeError;
              // Initialize can lose its reply while the owner is dying. Charge
              // this replacement request to the same generation even if death
              // only becomes provable on the next recovery tick.
              const identity = currentIdentity();
              // Review fix (PR #1217 MINOR 1): read liveness once; the same
              // verdict drives both the dead-owner relaunch check and the
              // pre-ensure probe gate.
              const liveness = ownerLiveness(owner.marker, identity);
              if (liveness === 'dead') checkDeadOwnerRelaunch(owner.marker, identity);
              // M-a5 (review fix, PR #1217 MAJOR 4): before ensuring a
              // replacement, run one more LOAD-BOUNDED probe whose timeout
              // comes from resolvePingPolicy (3000ms x max(1, loadavg1/cpuCount),
              // capped at 15000ms) — not a hardcoded literal. Under a
              // 16-session attach storm the central is alive but slow; a fixed
              // 2s probe sits below the idle policy base and can time out on a
              // healthy central, pushing every shim onto launchCentral().
              if (liveness !== 'dead') {
                const { resolvePingPolicy } = await import('./admission.js');
                const probe = await centralMcpPing(owner.marker.endpoint, resolvePingPolicy().pingTimeoutMs).catch(() => ({ kind: 'ambiguous' }));
                if (probe.kind === 'generation' && probe.generation === owner.generation) throw handshakeError;
              }
              await ensureReplacement();
              marker = readCentralClientMarker(markerPath);
              if (marker.schemaVersion !== 2 || marker.protocol !== 2) throw new Error('legacy_requires_cold_upgrade');
              checkCentralPluginAlignment(marker);
              if (options.attachment && marker.generation !== owner.generation) options.attachment.resume = true;
              owner = {
                marker,
                generation: marker.generation,
                sessionId: undefined,
                attachmentId,
                transportEpoch: 1,
                verifier: new FrameVerifier(marker, readAuthenticationKey(markerPath, marker))
              };
              pendingOwner = owner;
              handshakeId = mappings.nextId();
              handshake = await post(
                owner,
                { ...initializeMessage, id: handshakeId },
                AbortSignal.any([controller.signal, AbortSignal.timeout(SHIM_HANDSHAKE_RETRY_TIMEOUT_MS)])
              );
            } else {
              throw handshakeError;
            }
          }
          const reply = handshake.frames.find(m => m.id === handshakeId);
          if (!reply?.result || !PROTOCOLS.includes(reply.result.protocolVersion)) throw new Error('initialize_invalid');
          owner.protocolVersion = reply.result.protocolVersion;
          owner.sessionId = handshake.response.headers.get('mcp-session-id');
          if (!owner.sessionId) throw new Error('initialize_session_missing');
          if (options.attachment && handshake.response.headers.get('x-h2a-instance')) options.attachment.expectedInstance = handshake.response.headers.get('x-h2a-instance');
        }
        await post(owner, { jsonrpc: '2.0', method: 'notifications/initialized' });
        if (current) {
          current.events?.abort(); write({ jsonrpc: '2.0', method: 'notifications/h2a/session_state_gap', params: { reason: 'generation_replaced' } });
          adoptSuccessorCatalogue = marker.prefixId === current.marker.prefixId && marker.protocol === 2 &&
            marker.handoverCapabilities?.managedImage === false && current.marker.handoverCapabilities?.managedImage === false;
        }
        current = owner; pendingOwner = undefined; owners.add(owner);
        retireOwners();
      }
      transportState = 'READY';
      await refreshCatalogue(current).catch(() => { view.state = 'DEGRADED_CATALOGUE'; });
      if (options.attachment && !current.registration) {
        const advertisement = { attachmentId, shimVersion: announcedShimVersion(buildInfo), shimBuildId: buildInfo.buildId, shimProcessIdentity: options.attachment.shimProcessIdentity,
          attachmentProtocol: 1, handoverProtocol: 1, downstreamProtocolVersion: initialized.protocolVersion,
          servedDescriptorDigest: view.served.descriptorDigest, servedContractDigest: view.served.contractDigest, supportedCheckpointVersions: [1],
          capabilities: { listChanged: true, attachTransfer: true, admissionProof: true, transportResume: true },
          clientQualification: { profileId: `linux-${process.arch}-node${process.versions.node.split('.')[0]}` },
          sourceView: { ...viewOrigin, descriptorDigest: view.served.descriptorDigest, contractDigest: view.served.contractDigest } };
        const registered = await request(current, `/_h2a-central/shim/${attachmentId}/register`, { method: 'POST', headers: headers(current), body: JSON.stringify(advertisement) });
        if (registered.ok) current.registration = await registered.json();
      }
      notifications(current); return current;
    })().then(owner => {
      // A generation that proved its catalogue admits the registry tools: swap
      // the served list and tell the host, once per admission.
      admitCatalogue();
      startup = undefined;
      healthySince ??= clock.now(); unavailableReason = 'central_unavailable';
      relaunch = { generation: null, attempts: 0, dead: false }; return owner;
    }).catch(e => {
      // M-a2 (review fix, PR #1217 MAJOR 1): only a genuine admission/binding
      // refusal the central ANSWERED (reachedCentral + a registered admission
      // code) latches admission='refused'. Transient storm errors
      // (attachment_exists_resume_required, mutation_lock_unavailable, …)
      // stay retryable: supervision keeps reconnecting and a later generation
      // can still admit the catalogue.
      if (admitted && admission === 'pending' && e?.reachedCentral === true &&
          typeof e.refusal?.error === 'string' && isAdmissionRefusal(e.refusal.error)) {
        admission = 'refused';
      }
      if (e.message === 'legacy_requires_cold_upgrade' || e.message === 'deferred_paused') unavailableReason = e.message;
      else if (unavailableReason === 'deferred_paused') unavailableReason = 'central_unavailable';
      transportState = 'DEGRADED_TRANSPORT'; healthySince = undefined; recoveryStarted ??= clock.now(); failures++;
      const exhausted = relaunch.dead && relaunch.attempts >= MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS;
      const degraded = exhausted || clock.now() - recoveryStarted >= 60000;
      nextRecovery = clock.now() + (degraded ? 30000 * (0.8 + Math.random() * 0.4) : [1000, 2000, 4000, 8000, 15000][Math.min(failures - 1, 4)] * (0.5 + Math.random() / 2));
      throw unavailableReason === 'legacy_requires_cold_upgrade' ? new Error(unavailableReason, { cause: e }) : e;
    }).finally(() => { connecting = undefined; });
    return connecting;
  };
  // The backoff belongs to the generation we tried. A new publication can
  // wake recovery once, even during the passive watch after a failed relaunch.
  // Leave authentication, handover evidence and owner replacement to connect().
  const successorPublished = () => {
    if (!current || connecting) return false;
    try {
      const marker = readCentralClientMarker(markerPath);
      return marker.schemaVersion === 2 && marker.protocol === 2 && marker.state === 'ready' &&
        marker.generation !== current.generation && marker.generation !== relaunch.generation;
    } catch { return false; }
  };
  const available = async () => {
    if (connecting) return connecting;
    if (successorPublished()) return connect();
    if (current && transportState === 'READY') return current;
    if (transportState !== 'LAZY' && clock.now() < nextRecovery) throw new Error(unavailableReason);
    return connect();
  };
  // A not_started refusal carrying a handover hint (unmanaged quiesce-and-swap)
  // is re-dispatched on the successor within the request deadline instead of
  // surfacing as an error. Only provably undispatched attempts are retried.
  const handoverRetryOpen = entry => entry.handoverRetry && (entry.handoverAttempts ?? 0) < 80 &&
    Date.now() < entry.originalDeadline - 250 && Date.now() < entry.handoverRetryUntil;
  const redispatch = async (message, entry, waitMs) => {
    entry.handoverAttempts = (entry.handoverAttempts ?? 0) + 1;
    entry.owner = undefined; entry.dispatchState = 'local';
    entry.requestUid = randomUUID(); entry.requestNonce = randomUUID();
    entry.cancelWait?.();
    await new Promise(resolve => {
      const timer = setTimeout(resolve, waitMs);
      entry.cancelWait = () => { clearTimeout(timer); resolve(); };
    });
    entry.cancelWait = undefined;
    if (entry.terminalState !== null || stopped) return;
    return dispatch(message, entry);
  };
  // A1: answer Track reads locally (pure `.track` projections); dynamic load.
  let trackReadModule, trackReadNames;
  const localRead = (message, entry) => {
    if (message.method !== 'tools/call' || !lazy || transportState !== 'LAZY') return false;
    const name = message.params?.name, args = message.params?.arguments ?? {};
    if (name === 'h2a_identity_status') {
      const refused = { content: [{ type: 'text', text: JSON.stringify({ state: 'identity_disabled', lazy: true, root: options.attachment.root, workspaceRoot: options.workspaceRoot ?? process.cwd(), reason: 'a lazy bridge registers on its first identity-requiring call' }) }] };
      if (mappings.settle(entry)) write({ jsonrpc: '2.0', id: entry.downstreamId, result: refused });
      return true;
    }
    if (typeof name !== 'string' || !name.startsWith('track_') || entry.trackLocalTried || (trackReadNames?.size && !trackReadNames.has(name))) return false;
    // One local attempt per request: the fallback dispatch below must
    // reach central, not re-enter here while the memo is still empty.
    entry.trackLocalTried = true;
    // PORT-EDGE: inject (P8)
    trackReadModule ??= import('../../inject-ports.js');
    void trackReadModule.then(({ TRACK_READ_TOOL_DESCRIPTORS, callTrackReadTool }) => {
      // P13-4 (P14): rebuild while empty, so a Track registration
      // that lands while the first central connection is still
      // pending is picked up. Once the bridge leaves LAZY, local
      // reads are off and Track reads go to central.
      if (!trackReadNames || trackReadNames.size === 0) trackReadNames = new Set(TRACK_READ_TOOL_DESCRIPTORS.map(tool => tool.name));
      if (!trackReadNames.has(name)) { track(dispatch(message, entry)); return; }
      try {
        const result = callTrackReadTool({ cwd: options.workspaceRoot ?? process.cwd() }, name, args);
        if (mappings.settle(entry)) write({ jsonrpc: '2.0', id: entry.downstreamId, result: { content: [{ type: 'text', text: result.text }, ...(result.hint !== undefined ? [{ type: 'text', text: result.hint }] : [])] } });
      } catch (failure) {
        if (mappings.settle(entry)) write({ jsonrpc: '2.0', id: entry.downstreamId, result: { content: [{ type: 'text', text: failure instanceof Error ? failure.message : String(failure) }], isError: true } });
      }
    }, () => { trackReadNames ??= new Set(); track(dispatch(message, entry)); });
    return true;
  };
  const dispatch = async (message, entry) => {
    if (localRead(message, entry)) return;
    try {
      const owner = await Promise.race([available(), new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error(Date.now() >= entry.originalDeadline ? 'deadline_exceeded' : 'central_unavailable')), Math.min(transportState === 'LAZY' ? 10_000 : 2000, Math.max(0, entry.originalDeadline - Date.now())));
        timer.unref(); entry.waitTimer = timer;
        const cancelled = () => reject(new Error('cancelled'));
        entry.controller.signal.addEventListener('abort', cancelled, { once: true });
        entry.cancelWait = () => entry.controller.signal.removeEventListener('abort', cancelled);
      })]);
      clearTimeout(entry.waitTimer); entry.cancelWait?.();
      if (entry.terminalState !== null) return;
      if (entry.retiredGeneration && owner.generation === entry.retiredGeneration) {
        if (!handoverRetryOpen(entry)) throw new Error('central_unavailable');
        recover();
        return redispatch(message, entry, 250);
      }
      if (Date.now() >= entry.originalDeadline) throw new Error('deadline_exceeded');
      if (message.method === 'tools/call' && !view.canCall(message.params?.name, owner.protocolVersion)) {
        // No upstream contract yet (refresh lost or still running): establish
        // it before judging the tool, instead of refusing a callable tool.
        if (!view.upstream) await ensureCatalogue(owner).catch(() => { view.state = 'DEGRADED_CATALOGUE'; });
        if (entry.terminalState !== null) return;
        if (!view.canCall(message.params?.name, owner.protocolVersion)) {
          if (mappings.settle(entry, 'non-admission')) error(message.id, 'tool_unavailable_on_generation'); return;
        }
      }
      entry.owner = owner; entry.dispatchState = 'possible';
      const params = entry.progressToken ? { ...message.params, _meta: { ...message.params._meta, progressToken: entry.progressToken } } : message.params;
      const outgoing = { ...message, id: entry.upstreamId, ...(params ? { params } : {}) }; entry.requestDigest = digest(outgoing);
      const { frames } = await post(owner, outgoing,
        AbortSignal.any([controller.signal, entry.controller.signal, AbortSignal.timeout(Math.max(1, entry.originalDeadline - Date.now()))]), entry);
      for (const next of frames) {
        if (next.method) await receive(next, owner);
        else if (next.id === entry.upstreamId && mappings.settle(entry)) {
          if (options.attachment && message.method === 'tools/call' && message.params?.name === 'h2a_identity_status') {
            try { const status = JSON.parse(next.result.content[0].text); if (status.state === 'identity_ready') options.attachment.expectedInstance = status.instance; } catch { /* No identity was reported. */ }
          }
          write({ ...next, id: entry.downstreamId });
        }
      }
      if (entry.terminalState === null && mappings.settle(entry, 'unknown')) error(entry.downstreamId, 'outcome_unknown');
    } catch (e) {
      clearTimeout(entry.waitTimer);
      if (entry.terminalState !== null || stopped) return;
      if (entry.owner && nonAdmissionMatches(e.refusal, entry, message)) {
        if (e.refusal.handover && typeof e.refusal.handover === 'object') {
          entry.handoverRetry = true; entry.handoverRetryUntil ??= Date.now() + 30_000;
          // A committed source never serves again: never re-send to it. A
          // request racing its shutdown could lose its answer after dispatch
          // and be misreported as outcome_unknown although it never ran.
          if (e.refusal.handover.state === 'COMMITTED') entry.retiredGeneration = entry.owner.generation;
          if (handoverRetryOpen(entry)) return redispatch(message, entry, 150);
        }
        if (mappings.settle(entry, 'non-admission')) error(entry.downstreamId, e.refusal.reason, e.refusal.reason, true); return;
      }
      if (handoverRetryOpen(entry) && (entry.dispatchState !== 'possible' || e.applicationDispatched === false)) {
        if (entry.dispatchState === 'possible') recover();
        return redispatch(message, entry, 250);
      }
      if (entry.dispatchState === 'possible') { recover(); if (e.applicationDispatched === false) entry.dispatchState = 'not-sent'; }
      // A request that never reached the central answers retrySafe: replaying
      // it cannot double-dispatch. Only 'possible' means it may have run.
      if (mappings.settle(entry, 'error')) error(entry.downstreamId, entry.dispatchState === 'possible' ? 'outcome_unknown' : ['deadline_exceeded', 'legacy_requires_cold_upgrade'].includes(e.message) ? e.message : 'central_unavailable', e.message, entry.dispatchState !== 'possible');
    } finally { retireOwners(); }
  };
  const onMessage = message => {
    if (!rpc(message) || typeof message.method !== 'string' || (message.id !== undefined && !['number', 'string'].includes(typeof message.id))) {
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }); return;
    }
    if (message.id !== undefined && Buffer.byteLength(JSON.stringify(message.id)) > 1024) {
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request ID exceeds the frame budget' } }); return;
    }
    if (message.method === 'notifications/cancelled' && message.id === undefined) {
      const entry = mappings.cancel(message.params?.requestId);
      if (entry?.owner && entry.dispatchState === 'possible') track(post(entry.owner, { ...message, params: { ...message.params, requestId: entry.upstreamId } }).catch(() => {}));
      return;
    }
    if (message.method === 'initialize') {
      if (initialized) { error(message.id, 'already_initialized'); return; }
      const protocolVersion = PROTOCOLS.includes(message.params?.protocolVersion) ? message.params.protocolVersion : PROTOCOLS[0];
      const handshake = { protocolVersion };
      initialized = handshake;
      const reply = () => write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: '@sentropic/h2a', version: announcedShimVersion(buildInfo) } } });
      // M-a2 (review fix, PR #1217 BLOCKING 2): answer initialize locally and
      // immediately ONLY where the old path would have answered successfully —
      // a central outage (connect() fails without a verified central answer)
      // or an already-degraded bridge (startup set). A central that ANSWERED
      // and refused admittance (missing memory binding, lock digest mismatch)
      // still fails the initialize with the typed refusal, as
      // registry-memory-round3.test.js documents: the local fast answer must
      // not hide a real misconfiguration. The host's ~15-minute failure cache
      // is protected on the outage path, which is the storm case.
      if (startup || !options.registryTools) {
        answered = true;
        reply();
        if (!lazy) track(connect().catch(() => {}));
        return;
      }
      const answerLocal = () => { if (initialized === handshake && !answered) { answered = true; reply(); } };
      // A TYPED non-admission the central ANSWERED is a refusal, not an
      // outage: `post` stamps `reachedCentral` on the error directly from the
      // verified response. A transport death carries no verified response, so
      // it stays a local acknowledgement.
      const refused = e => nonAdmissionMatches(e.refusal, handshake, message) ||
        (e?.reachedCentral === true && typeof e.refusal?.error === 'string' && isAdmissionRefusal(e.refusal.error));
      track(connect().then(() => false, e => refused(e))
        .then(isRefusal => {
          if (!isRefusal) { answerLocal(); return; }
          // The central refused admittance: the handshake fails and the
          // admitted catalogue never becomes visible to this session.
          admission = 'refused'; initialized = undefined;
          error(message.id, 'central_unavailable', 'the central refused this attachment admission');
        }));
      return;
    }
    // Registry tools are only served once a generation admits them; the local
    // catalogue is served as soon as the handshake is answered.
    if (!initialized || (admitted && admission !== 'admitted')) {
      // Nothing was dispatched: a request refused here is always retry-safe.
      // An unadmitted catalogue is the OUTAGE case the client must retry, so it
      // answers the typed outage error (a distinct `admission_pending` would
      // force every client to learn a second, private error name); only a
      // missing handshake stays `initialize_required`.
      if (message.id !== undefined) error(message.id,
        initialized ? 'central_unavailable' : 'initialize_required', initialized ? unavailableReason : undefined, true);
      return;
    }
    if (startup && message.method === 'tools/call') {
      if (message.id !== undefined) error(message.id, 'central_unavailable', unavailableReason, true);
      return;
    }
    if (message.method === 'notifications/initialized') return;
    if (message.method === 'tools/list') {
      if (message.id !== undefined) {
        try { write({ jsonrpc: '2.0', id: message.id, result: view.page(message.params?.cursor) }); }
        catch (e) { error(message.id, 'catalogue_unavailable', e.message); }
      }
      return;
    }
    if (message.id === undefined) {
      if (current && transportState === 'READY') track(post(current, message).catch(() => {})); return;
    }
    let entry;
    const offeredDeadline = message.params?._meta?.deadline;
    const deadline = Number.isSafeInteger(offeredDeadline) ? Math.min(Date.now() + 55_000, offeredDeadline) : Date.now() + 55_000;
    try { entry = mappings.begin(message, undefined, deadline); }
    catch (e) { error(message.id, e.message); return; }
    track(dispatch(message, entry));
  };
  const onData = bytes => {
    buffer += decoder.write(Buffer.from(bytes));
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (discarding) { discarding = false; continue; }
      if (Buffer.byteLength(line) > 4 * 1024 * 1024) { error(null, 'input_budget'); continue; }
      try { onMessage(JSON.parse(line)); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    }
    if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) { buffer = ''; discarding = true; error(null, 'input_budget'); }
  };
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  const stop = () => {
    if (stopped) return; stopped = true; controller.abort(); mappings.close();
    for (const owner of owners) owner.events?.abort(); options.stdin.off('data', onData); options.stdin.pause(); finish();
  };
  options.stdin.on('data', onData); options.stdin.once('end', stop); options.stdin.once('close', stop);
  options.signal?.addEventListener('abort', stop, { once: true }); if (options.signal?.aborted) stop();
  const supervision = clock.setInterval(() => {
    if (stopped || !initialized || leasing || transportState === 'LAZY') return; leasing = true;
    return track((async () => {
      if (transportState !== 'READY') {
        if (clock.now() < nextRecovery && !successorPublished()) return;
        try { await connect(); } catch { /* connect retains the bounded recovery schedule */ }
        return;
      }
      if (healthySince && clock.now() - healthySince >= 10000) { failures = 0; recoveryStarted = undefined; }
      if (!view.upstream) await ensureCatalogue(current).catch(() => { view.state = 'DEGRADED_CATALOGUE'; });
      const observed = readCentralClientMarker(markerPath);
      if (observed.schemaVersion !== 2 || observed.protocol !== 2) { recover(observed); return; }
      if (observed.generation !== current.marker.generation) { recover(observed); return; }
      await pollOffer(current);
      if (clock.now() - (current.lastLease ?? 0) >= 5000) {
        let response;
        try { response = await request(current, `/_h2a-central/lease/${current.sessionId}`, { headers: headers(current) }); }
        catch (error) {
          // A lost lease response does not close the notification transport.
          // Resuming it changes the inventory, and a frozen source refuses
          // resume altogether, stranding its transfer ACK. Stream loss still
          // drives recovery through the notification reader.
          if (transientFetchError(error) && transportState === 'READY' && eventOwner === current) return;
          throw error;
        }
        if (!response.ok) throw new Error('lease_unavailable');
        const status = await response.json();
        if (options.attachment && status.state === 'identity_ready' && status.instance) options.attachment.expectedInstance = status.instance;
        current.lastLease = clock.now(); notifications(current);
      }
    })().catch(() => recover()).finally(() => { leasing = false; }));
  }, 1000);
  supervision.unref(); await ended;
  clock.clearInterval(supervision); options.signal?.removeEventListener('abort', stop);
  options.stdin.off('end', stop); options.stdin.off('close', stop);
  await Promise.allSettled([...work]); await writer.catch(() => {});
  if (current?.sessionId) {
    try { await request(current, current.marker.endpoint, { method: 'DELETE', headers: headers(current), signal: AbortSignal.timeout(1000) }); } catch { /* Central retains authority until explicit disconnect or proved death and drain. */ }
  }
}
