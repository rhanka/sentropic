// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChoosingParts } from './choosing.js';
import { TEXTS } from './texts.js';

export async function login({ keyboard, screen, models, env }: ChoosingParts): Promise<boolean> {
  if (!keyboard) return false;
  const cancel = new AbortController(), { signal } = cancel;
  const deadline = Date.now() + 5 * 60_000;
  const expire = () => cancel.abort(TEXTS.loginExpired);
  let timer = setTimeout(expire, deadline - Date.now());
  const free = keyboard.onInterrupt(() => cancel.abort(TEXTS.loginCancelled));
  let discard: (() => Promise<void>) | undefined;
  try {
    const { MistralVibeEnrollmentProvider } = await import('@sentropic/llm-mesh/enrollment');
    const provider = new MistralVibeEnrollmentProvider({
      fetchFn: (url, init) => fetch(url, { ...init, signal, redirect: 'error' }),
      sleep: (ms) => delay(ms, undefined, { signal }),
    });
    const session = await provider.start({ mode: 'cli', configRef: '', redirectUri: '', ownerScope: 'stp-local' });
    discard = () => provider.cancel(session.enrollmentId);
    if (session.kind !== 'authorization-url') throw new Error();
    const remaining = Math.min(Date.parse(session.expiresAt), deadline) - Date.now();
    clearTimeout(timer);
    if (remaining > 0) timer = setTimeout(expire, remaining);
    else expire();
    signal.throwIfAborted();
    const url = new URL(session.url);
    screen.text(`${TEXTS.loginOpen}\n${url.href}`);
    if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      const browser = spawn('xdg-open', [url.href], { env, stdio: 'ignore', detached: true });
      browser.once('error', () => {});
      browser.unref();
    }
    const { credential } = await provider.pollForCompletion(session.enrollmentId);
    signal.throwIfAborted();
    if (!credential?.accessToken) throw new Error();
    await models.importKey(credential.accessToken, signal);
    screen.line('notice', TEXTS.loginSaved);
    return true;
  } catch {
    screen.line('warning', signal.reason === TEXTS.loginCancelled ? TEXTS.loginCancelled
      : signal.aborted ? TEXTS.loginExpired : TEXTS.loginFailed);
    return false;
  } finally {
    clearTimeout(timer);
    free();
    await discard?.();
  }
}
