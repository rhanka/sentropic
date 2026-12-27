// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { authFilePath, isExpired, readAuth, writeAuth, type SentropicAuthToken } from '../enrolment-client/auth-token.js';
import { buildAuthorizeRequest, randomState } from '../enrolment-client/enroll-flow.js';
import {
  discoverAuthorizationServer, exchangeAuthorizationCode, expiryOf, refreshTokenGrant, startLoopbackReceiver,
  validateAccessTokenClaims, validateIdToken, type TokenSet,
} from '../enrolment-client/oauth-pkce.js';
import { REFRESH_LOCK_BUSY, REFRESH_LOCK_WAIT_MS, withRefreshLock } from '../enrolment-client/refresh-lock.js';
import { assertPrivateDirectory, ensurePrivateDirectory } from '../local/paths.js';
import { assertSafeEndpoint } from '../enrolment-client/publish-config.js';

const CLIENT_ID = 'h2a-cli';
const SCOPES = 'pages:artifacts:read pages:artifacts:write offline_access';
const SIGN_IN = 'Run `cluster-mesh pages login` to sign in to Pages.';

export class PagesError extends Error {}

export function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PagesError('Invalid Pages response.');
  return input as Record<string, unknown>;
}

export function field(input: Record<string, unknown>, name: string): string {
  const value = input[name];
  if (typeof value !== 'string' || !value) throw new PagesError('Invalid Pages response.');
  return value;
}

export interface PagesConnection {
  issuer: string;
  resource: string;
  authDir: string;
}

export class PagesClient {
  private readonly scope: { federation: string; issuer: string; resource: string };
  private readonly authDir: string;
  private readonly resourceUrl: URL;

  constructor(connection: PagesConnection) {
    assertSafeEndpoint(connection.issuer, 'Pages authorization server');
    this.resourceUrl = assertSafeEndpoint(connection.resource, 'Pages server');
    this.scope = { federation: 'pages', issuer: connection.issuer, resource: connection.resource };
    this.authDir = resolve(connection.authDir);
  }

  private checkStorage(): boolean {
    const uid = process.getuid?.() ?? -1;
    let ancestor = this.authDir;
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
    if (realpathSync(ancestor) !== ancestor) throw new PagesError('Pages credentials path contains a symbolic link.');
    const parent = lstatSync(dirname(this.authDir), { throwIfNoEntry: false });
    if (parent && (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0)) {
      throw new PagesError('The Pages credentials parent directory must be owned by you and writable only by you.');
    }
    if (ancestor !== this.authDir) return false;
    assertPrivateDirectory(this.authDir, uid);
    const file = lstatSync(authFilePath(this.authDir), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o777) !== 0o600)) {
      throw new PagesError('Pages credentials must be a regular file owned by you with mode 0600 and no other links.');
    }
    return true;
  }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    this.checkStorage();
    ensurePrivateDirectory(this.authDir, process.getuid?.() ?? -1);
    const result = await withRefreshLock(authFilePath(this.authDir), REFRESH_LOCK_WAIT_MS, fn);
    if (result === REFRESH_LOCK_BUSY) throw new PagesError('Pages credentials are busy. Try again.');
    return result;
  }

  private save(tokens: TokenSet, previous?: SentropicAuthToken): SentropicAuthToken {
    const { issuer, resource } = this.scope;
    const { subject } = validateAccessTokenClaims(tokens.accessToken, { issuer, resource, clientId: CLIENT_ID });
    const expiry = expiryOf(tokens, Date.now());
    const { refreshToken } = tokens;
    if (!refreshToken || expiry === undefined || expiry <= Date.now() || expiry > 8.64e15 ||
        (previous && (subject !== previous.subject || refreshToken === previous.refreshToken))) {
      throw new PagesError('Pages login did not return usable renewable credentials.');
    }
    const token = { ...this.scope, server: new URL(resource).origin, subject, accessToken: tokens.accessToken,
      refreshToken, expiresAt: new Date(expiry).toISOString() };
    if (!this.checkStorage()) throw new PagesError('Pages credentials directory disappeared.');
    writeAuth(token, this.authDir);
    return token;
  }

  async login(open: (url: string) => void | Promise<void>): Promise<void> {
    this.checkStorage();
    const { issuer, resource } = this.scope;
    const meta = await discoverAuthorizationServer(issuer, fetch, CLIENT_ID);
    const state = randomState();
    const nonce = randomState();
    const receiver = await startLoopbackReceiver({
      port: 0, state, issuer, requireIss: meta.issParameterSupported, timeoutMs: 120_000,
    });
    try {
      const request = buildAuthorizeRequest({
        authorizeUrl: meta.authorizationEndpoint, clientId: CLIENT_ID, resource,
        redirectUri: receiver.redirectUri, scope: SCOPES, nonce,
      }, undefined, state);
      await open(request.url);
      const code = await receiver.code;
      const tokens = await exchangeAuthorizationCode(fetch, meta, {
        clientId: CLIENT_ID, code, redirectUri: receiver.redirectUri, verifier: request.verifier, resource,
      });
      if (tokens.idToken) validateIdToken(tokens.idToken, { issuer, clientId: CLIENT_ID, nonce, now: Date.now() });
      await this.locked(async () => this.save(tokens));
    } finally {
      await receiver.close();
    }
  }

  private async accessToken(rejected?: string, subject?: string): Promise<SentropicAuthToken> {
    const { issuer, resource } = this.scope;
    const read = () => {
      if (!this.checkStorage()) return undefined;
      const token = readAuth(this.scope, this.authDir, true);
      if (token?.issuer !== issuer || token.resource !== resource || token.federation !== this.scope.federation ||
          !token.expiresAt) return undefined;
      const claims = validateAccessTokenClaims(token.accessToken, { issuer, resource, clientId: CLIENT_ID });
      return token.subject === claims.subject ? token : undefined;
    };
    const usable = (token: SentropicAuthToken) => token.accessToken !== rejected && !isExpired(token, Date.now() + 15_000);
    const bound = (token: SentropicAuthToken | undefined): SentropicAuthToken => {
      if (!token || (subject && token.subject !== subject)) throw new PagesError(SIGN_IN);
      return token;
    };
    const stored = bound(read());
    if (usable(stored)) return stored;
    return this.locked(async () => {
      const current = bound(read());
      if (usable(current)) return current;
      if (!current.refreshToken) throw new PagesError(SIGN_IN);
      const meta = await discoverAuthorizationServer(issuer, fetch, CLIENT_ID);
      // A lost token response can still mean the server consumed the grant.
      // Keep the access token and retire the old refresh token before sending it.
      if (!this.checkStorage()) throw new PagesError(SIGN_IN);
      writeAuth({ ...current, refreshToken: undefined }, this.authDir);
      try {
        const tokens = await refreshTokenGrant(fetch, meta, { clientId: CLIENT_ID, resource, refreshToken: current.refreshToken });
        return this.save(tokens, current);
      } catch {
        throw new PagesError(`Pages credentials could not be renewed. ${SIGN_IN}`);
      }
    });
  }

  async rpc(method: 'tools/list' | 'tools/call', params?: object, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 120_000);
    timeout.unref();
    try {
      return await this.request(method, params, controller.signal);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  private async request(method: 'tools/list' | 'tools/call', params: object | undefined, signal: AbortSignal) {
    const id = randomUUID();
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const send = (accessToken: string) => fetch(this.resourceUrl, {
      method: 'POST', redirect: 'error', body,
      signal,
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' },
    });
    const token = await this.accessToken();
    let response = await send(token.accessToken);
    if (response.status === 401) {
      await response.body?.cancel();
      signal.throwIfAborted();
      response = await send((await this.accessToken(token.accessToken, token.subject)).accessToken);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PagesError(response.status === 401 ? SIGN_IN : `Pages returned HTTP ${response.status}.`);
    }
    const reply = record(await response.json());
    if (reply.jsonrpc !== '2.0' || reply.id !== id) throw new PagesError('Invalid Pages MCP response.');
    if (reply.error) {
      const { code } = record(reply.error);
      throw new PagesError(typeof code === 'number' ? `Pages MCP error ${code}.` : 'Pages MCP request failed.');
    }
    return record(reply.result);
  }

  allowsInsecureLocalUrl(url: URL): boolean {
    return this.resourceUrl.protocol === 'http:' && url.origin === this.resourceUrl.origin;
  }

  async tool(name: string, args: object): Promise<Record<string, unknown>> {
    const result = await this.rpc('tools/call', { name, arguments: args });
    const envelope = record(result.structuredContent);
    if (result.isError || envelope.ok !== true) {
      const code = record(envelope.error).code;
      const suffix = typeof code === 'string' && /^[a-z_]{1,64}$/u.test(code) ? ` (${code})` : '';
      throw new PagesError(`${name} failed${suffix}.`);
    }
    return record(envelope.output);
  }
}
