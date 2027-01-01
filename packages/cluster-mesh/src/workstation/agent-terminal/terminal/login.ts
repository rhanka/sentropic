// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChoosingParts } from './choosing.js';
import { TEXTS } from './texts.js';

export async function login({ keyboard, screen, models, env }: ChoosingParts): Promise<boolean> {
  if (!keyboard) return false;
  const cancel = new AbortController();
  const timeout = AbortSignal.timeout(5 * 60_000);
  let signal = AbortSignal.any([cancel.signal, timeout]);
  const free = keyboard.onInterrupt(() => cancel.abort());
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
    const expires = Date.parse(session.expiresAt) - Date.now();
    if (!(expires > 0)) {
      screen.line('warning', TEXTS.loginExpired);
      return false;
    }
    signal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(expires, 5 * 60_000))]);
    signal.throwIfAborted();
    const url = new URL(session.url);
    if (url.username || url.password) throw new Error();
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
    screen.line('warning', cancel.signal.aborted ? TEXTS.loginCancelled
      : signal.aborted ? TEXTS.loginExpired : TEXTS.loginFailed);
    return false;
  } finally {
    free();
    await discard?.();
  }
}
