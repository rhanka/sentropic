import { Agent, request, createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { CENTRAL_PROBE_PATH, ConnectionAuthentication, FrameVerifier, isControlRequest } from './authentication.js';
import { readState } from './state.js';
import { digest } from './wire.js';
import { validate } from './formats.js';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_BYTES = 4 * 1024 * 1024;
const headersOf = headers => Object.fromEntries(headers.entries());
async function bytesOf(stream, signal) {
  if (signal?.aborted) {
    stream.destroy?.();
    throw signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  const onAbort = () => {
    const err = signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    stream.destroy?.(err instanceof Error ? err : new Error(String(err)));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks = []; let bytes = 0;
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error('http_frame_budget');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
export function readAuthenticationKey(markerPath, marker) {
  validate('marker', marker);
  const directory = dirname(markerPath);
  const domain = readState(join(directory, 'authority-domain.json'), 'authorityDomain')?.value;
  if (!domain || domain.prefixId !== marker.prefixId || domain.namespaceId !== marker.namespaceId ||
    domain.canonicalMarkerLocation !== markerPath || domain.canonicalRoot !== marker.root || domain.uid !== marker.uid) throw new Error('authority_marker_mismatch');
  const secret = readState(join(marker.stateDirectory, marker.authKeyReference), 'secret')?.value;
  if (!secret || secret.purpose !== 'authentication' || secret.authorityBinding !== digest({ canonicalMarkerLocation: markerPath,
    prefixId: marker.prefixId, uid: marker.uid })) throw new Error('authentication_key_mismatch');
  return Buffer.from(secret.key, 'hex');
}

// Each operation owns its agent. Challenge and application use exactly the same
// socket; a close/reconnect cannot silently move the body to a new listener.
// A handshake that dies before the application is dispatched never reached
// the server (the POST was never sent), so exactly one immediate retry with
// a fresh challenge is safe: it cannot double-execute, replay a consumed
// nonce, or move a body. Only connection-level deaths retry, and only while
// nothing was dispatched; logical, authentication and abort errors never do.
// Each attempt re-reads the marker, so a truly retired server still fails
// fast instead of masking.
// A verified response the central SENT is proof it was reached, even when the
// status is a refusal: the marker is stamped so a caller can tell "the central
// answered and judged me" from a transport outage (no marker means the request
// never got an authenticated answer).
const markReached = response => { if (response && typeof response === 'object') response.reachedCentral = true; return response; };
const transientHandshakeDeath = error =>
  error?.message === 'challenge_connection_lost' || error?.message === 'socket hang up' ||
  (typeof error?.code === 'string' && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(error.code));
/** @param {*} options */
export async function authenticatedHttpRequest(markerPath, marker, url, options = {}) {
  for (let attempt = 0; ; attempt++) {
  let key;
  try { key = readAuthenticationKey(markerPath, marker); }
  catch (error) { error.applicationDispatched = false; throw error; }
  const endpoint = new URL(url);
  if (endpoint.origin !== new URL(marker.endpoint).origin || endpoint.search || endpoint.hash) throw new Error('authentication_endpoint_mismatch');
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const auth = new ConnectionAuthentication(marker, key), verifier = new FrameVerifier(marker, key);
  let socket, applicationDispatched = false;
  const exchange = (url, method, headers, body, requiredSocket) => new Promise((resolve, reject) => {
    const req = request(url, { agent, method, headers, signal: options.signal }, resolve);
    req.on('error', reject);
    req.once('socket', assigned => {
      if (requiredSocket && (assigned !== requiredSocket || assigned.destroyed)) {
        req.destroy(new Error('challenge_connection_lost')); return;
      }
      socket = assigned;
      if (requiredSocket) applicationDispatched = true;
      req.end(body);
    });
  });
  try {
    const clientNonce = randomBytes(32).toString('hex');
    const wireBody = { method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body ?? null };
    const path = endpoint.pathname, probe = path === CENTRAL_PROBE_PATH;
    const challengePath = probe ? 'probe-challenge' : isControlRequest(path, wireBody) ? 'control-challenge' : 'challenge';
    // The probe slot is reserved for the authenticated control principal only.
    const challengeHeaders = probe ? { 'x-h2a-probe-grant': auth.probeGrant(clientNonce) } : {};
    const response = await exchange(new URL(`/_h2a-central/${challengePath}/${clientNonce}`, marker.endpoint), 'GET', challengeHeaders, undefined);
    const proof = JSON.parse(await bytesOf(response, options.signal));
    if (probe && response.statusCode === 401) throw Object.assign(new Error(proof.error), { status: 401 });
    if (response.statusCode !== 200 || !auth.verifyChallenge(proof, clientNonce)) throw new Error('readiness_invalid');
    const challengedSocket = socket;
    const attachmentId = options.attachmentId ?? 'control', transportEpoch = options.transportEpoch ?? 1;
    const signed = auth.request(proof, path, wireBody, { attachmentId, transportEpoch, requestUid: options.requestUid, requestNonce: options.requestNonce });
    const body = JSON.stringify(wireBody);
    const incoming = await exchange(endpoint, 'POST', { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
      'x-h2a-proof': Buffer.from(JSON.stringify(signed)).toString('base64url') }, body, challengedSocket);
    const expected = { attachmentId, transportEpoch, requestUid: signed.requestUid, ...(probe ? { channel: 'probe' } : {}) };
    const type = String(incoming.headers['content-type'] ?? '');
    if (!type.includes('text/event-stream')) {
      const frame = JSON.parse(await bytesOf(incoming, options.signal));
      if (probe && incoming.statusCode === 401) throw Object.assign(new Error(frame.error), { status: 401 });
      const payload = verifier.accept(frame, expected);
      agent.destroy();
      const serialized = payload.body === null ? '' : JSON.stringify(payload.body);
      return markReached({ ok: payload.status >= 200 && payload.status < 300, status: payload.status,
        headers: { get: name => payload.headers[name.toLowerCase()] ?? null },
        body: null, text: async () => serialized, json: async () => payload.body });
    }
    // SSE frames authenticate metadata and each message before a caller sees it.
    const metadata = JSON.parse(Buffer.from(String(incoming.headers['x-h2a-response']), 'base64url').toString());
    const status = verifier.accept(metadata, expected);
    async function* stream() {
      let buffer = ''; const decoder = new StringDecoder('utf8');
      try {
        for await (const chunk of incoming) {
          buffer += decoder.write(chunk);
          if (Buffer.byteLength(buffer) > MAX_BYTES) throw new Error('http_frame_budget');
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const event = buffer.slice(0, boundary.index); buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const frame = JSON.parse(data);
            const isNotification = frame.header?.channel === 'notifications';
            const checking = isNotification && options.notificationVerifier ? options.notificationVerifier : verifier;
            const payload = checking.accept(frame, { ...expected, requestUid: isNotification ? null : signed.requestUid });
            yield Buffer.from(`data: ${JSON.stringify(payload)}\n\n`);
          }
        }
      } finally { agent.destroy(); }
    }
    return markReached({ ok: status.status >= 200 && status.status < 300, status: status.status,
      headers: { get: name => status.headers[name.toLowerCase()] ?? null }, body: stream(),
      text: async () => { let result = ''; for await (const chunk of stream()) result += chunk; return result; },
      json: async () => { throw new Error('sse_not_json'); } });
  } catch (error) {
    agent.destroy();
    error.applicationDispatched = applicationDispatched;
    if (attempt === 0 && applicationDispatched === false && transientHandshakeDeath(error)) continue;
    throw error;
  }
  }
}

export function createAuthenticatedServer(auth, fetch, getHealth) {
  const activeResponses = new Set();
  const pendingChallenges = new Set();
  const server = createServer(async (incoming, outgoing) => {
    const done = () => { activeResponses.delete(outgoing); };
    activeResponses.add(outgoing);
    outgoing.once('finish', done);
    outgoing.once('close', done);
    const sendPlain = (status, body) => { outgoing.writeHead(status, { 'content-type': 'application/json' }); outgoing.end(JSON.stringify(body)); };
    let admitted, ownership;
    try {
      const path = new URL(incoming.url, auth.marker.endpoint).pathname;
      if (incoming.method === 'GET' && path === '/_h2a-central/ping') { sendPlain(200, { generation: auth.marker.generation }); return; }
      if (incoming.method === 'GET' && path === '/_h2a-central/health') {
        const health = typeof getHealth === 'function' ? getHealth() : {};
        sendPlain(200, {
          ok: true,
          generation: auth.marker.generation,
          ...(auth.marker.packageVersion ? { packageVersion: auth.marker.packageVersion } : {}),
          state: auth.ready ? 'ready' : 'starting',
          pid: auth.marker.pid,
          ledgerMigrationComplete: true,
          ...health
        });
        return;
      }
      const challenge = /^\/_h2a-central\/(?:(control|probe)-)?challenge\/([^/]+)$/.exec(path);
      if (incoming.method === 'GET' && challenge) {
        if (auth.ready === false) throw new Error('readiness_unavailable');
        const proof = auth.challenge(incoming.socket, challenge[2], challenge[1] ?? 'data', incoming.headers['x-h2a-probe-grant']);
        if (challenge[1] !== 'probe') pendingChallenges.add(incoming.socket);
        sendPlain(200, proof); return;
      }
      pendingChallenges.delete(incoming.socket);
      if (incoming.method !== 'POST' || incoming.headers.authorization || !incoming.headers['x-h2a-proof']) throw new Error('authentication_required');
      if (incoming.headers.host !== new URL(auth.marker.endpoint).host) throw new Error('authentication_authority_invalid');
      const envelope = JSON.parse(await bytesOf(incoming));
      if (Object.keys(envelope).sort().join(',') !== 'body,headers,method' || !['GET', 'POST', 'DELETE'].includes(envelope.method) ||
        (envelope.body !== null && typeof envelope.body !== 'string') || !envelope.headers || typeof envelope.headers !== 'object') throw new Error('wire_body_invalid');
      const proof = JSON.parse(Buffer.from(String(incoming.headers['x-h2a-proof']), 'base64url').toString());
      admitted = auth.admit(incoming.socket, proof, path, envelope);
      ownership = { attachmentId: admitted.attachmentId ?? 'control', transportEpoch: admitted.transportEpoch ?? 1,
        channel: path === CENTRAL_PROBE_PATH ? 'probe' : 'responses', requestUid: admitted.requestUid };
      const headers = new Headers(envelope.headers);
      headers.delete('authorization'); headers.delete('x-h2a-proof'); headers.delete('content-length');
      headers.set('x-h2a-auth-attachment-id', admitted.attachmentId ?? 'control');
      headers.set('x-h2a-auth-transport-epoch', String(admitted.transportEpoch ?? 1));
      headers.set('host', new URL(auth.marker.endpoint).host);
      const controller = new AbortController();
      outgoing.once('close', () => controller.abort());
      const response = await fetch(new Request(new URL(path, auth.marker.endpoint), {
        method: envelope.method, headers, ...(envelope.body !== null ? { body: envelope.body } : {}), signal: controller.signal
      }), admitted);
      const metadata = { status: response.status, headers: headersOf(response.headers) };
      if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        const text = await response.text();
        let body = text ? JSON.parse(text) : null;
        if (body?.accepted === false && body?.execution === 'not_started') {
          let rpc; try { rpc = JSON.parse(envelope.body); } catch { rpc = envelope.body; }
          body = { ...body, requestUid: admitted.requestUid, requestNonce: admitted.requestNonce, generation: auth.marker.generation,
            publicationEpoch: auth.marker.publicationEpoch, method: rpc?.method ?? envelope.method, requestDigest: digest(rpc), reason: body.reason ?? body.error };
        }
        const frame = auth.frame({ ...metadata, body }, ownership);
        outgoing.writeHead(response.status, { 'content-type': 'application/json' });
        // Keep an authenticated body even for logical 204/202 responses.
        if (response.status === 204) outgoing.statusCode = 200;
        outgoing.end(JSON.stringify(frame)); return;
      }
      outgoing.writeHead(response.status, { 'content-type': 'text/event-stream',
        'x-h2a-response': Buffer.from(JSON.stringify(auth.frame(metadata, ownership))).toString('base64url') });
      outgoing.flushHeaders();
      if (envelope.method === 'GET') done();
      let buffer = ''; const decoder = new StringDecoder('utf8'); const reader = response.body.getReader();
      const releaseReader = () => { void reader.cancel().catch(() => {}); };
      outgoing.once('close', releaseReader);
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          buffer += decoder.write(Buffer.from(value));
          if (Buffer.byteLength(buffer) > MAX_BYTES) throw new Error('http_frame_budget');
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const event = buffer.slice(0, boundary.index); buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const message = JSON.parse(data);
            const notification = message.method && message.id === undefined;
            const frame = auth.frame(message, notification ? { ...ownership, channel: 'notifications', requestUid: null } : ownership);
            if (!outgoing.write(`data: ${JSON.stringify(frame)}\n\n`)) await new Promise(resolve => {
              const done = () => { outgoing.off('drain', done); outgoing.off('close', done); resolve(); };
              outgoing.once('drain', done); outgoing.once('close', done); if (outgoing.destroyed) done();
            });
          }
        }
      } finally { outgoing.off('close', releaseReader); await reader.cancel().catch(() => {}); }
      outgoing.end();
    } catch (error) {
      auth.rejectedRequests = (auth.rejectedRequests ?? 0) + 1;
      if (outgoing.headersSent) { outgoing.destroy(error); return; }
      if (admitted) {
        const payload = { status: 409, headers: {}, body: { error: error.message } };
        const frame = auth.frame(payload, ownership);
        sendPlain(409, frame);
      } else sendPlain(401, { error: error.message });
    }
  });
  server.on('connection', socket => socket.once('close', () => { pendingChallenges.delete(socket); auth.forget(socket); }));
  // Upgrade / Expect paths never admit unsigned bodies.
  server.on('checkContinue', (_req, res) => { res.writeHead(401); res.end(); });
  server.on('upgrade', (_req, socket) => socket.destroy());
  return Object.assign(server, {
    inFlightResponses: () => activeResponses.size,
    pendingChallenges: () => pendingChallenges.size
  });
}
