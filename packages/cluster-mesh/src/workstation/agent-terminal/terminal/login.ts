// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChoosingParts } from './choosing.js';
import { connectionFailure, ModelProblem } from '../models/index.js';
import { connectionText } from './texts.js';

export async function login({ keyboard, screen, models, env }: ChoosingParts): Promise<boolean> {
  if (!keyboard) return false;
  const words = connectionText(env), cancel = new AbortController(), { signal } = cancel;
  const deadline = Date.now() + 5 * 60_000;
  const expire = () => cancel.abort(words.expired);
  let timer = setTimeout(expire, deadline - Date.now());
  const free = keyboard.onInterrupt(() => cancel.abort(words.cancelled));
  let discard: (() => Promise<void>) | undefined;
  try {
    const { MistralVibeEnrollmentProvider } = await import('@sentropic/llm-mesh/enrollment');
    const provider = new MistralVibeEnrollmentProvider({ signal, sleep: (ms) => delay(ms, undefined, { signal }) });
    const session = await provider.start({ mode: 'cli', configRef: '', redirectUri: '', ownerScope: 'stp-local' });
    discard = () => provider.cancel(session.enrollmentId);
    if (session.kind !== 'authorization-url') throw new Error();
    const parsed = Date.parse(session.expiresAt);
    const remaining = (Number.isFinite(parsed) ? Math.min(parsed, deadline) : deadline) - Date.now();
    clearTimeout(timer);
    if (remaining > 0) timer = setTimeout(expire, remaining);
    else expire();
    signal.throwIfAborted();
    const url = new URL(session.url);
    screen.text(`${words.open(Math.ceil(remaining / 1000))}\n${url.href}`);
    if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      const browser = spawn('xdg-open', [url.href], { env, stdio: 'ignore', detached: true });
      browser.once('error', () => {});
      browser.unref();
    }
    const { credential } = await provider.pollForCompletion(session.enrollmentId);
    signal.throwIfAborted();
    if (!credential?.accessToken) throw new Error();
    await models.importKey(credential.accessToken, signal, credential.expiresAt);
    if (Date.parse(credential.expiresAt ?? '') <= Date.now()) {
      screen.line('warning', words.savedExpired);
      return false;
    }
    screen.line('notice', words.saved);
    return true;
  } catch (error) {
    screen.line('warning', error instanceof ModelProblem && error.cause !== undefined
      ? error.message : connectionFailure(signal.aborted ? signal.reason : error, words));
    return false;
  } finally {
    clearTimeout(timer);
    free();
    await discard?.();
  }
}

export async function logout({ keyboard, screen, models, env }: ChoosingParts): Promise<boolean> {
  const words = connectionText(env);
  if (!keyboard) { screen.line('warning', words.terminal); return false; }
  try {
    if ((await models.accounts?.())?.length === 0) { screen.line('notice', words.saveNone); return true; }
  } catch (error) {
    screen.line('warning', connectionFailure(error, { ...words, failed: words.removeFailed }));
    return false;
  }
  const answer = await keyboard.read(words.confirm);
  if (answer.kind !== 'line' || !words.yes.test(answer.text.trim())) return false;
  try { await models.removeKey(); }
  catch (error) {
    screen.line('warning', error instanceof ModelProblem && error.cause !== undefined
      ? error.message : connectionFailure(error, { ...words, failed: words.removeFailed }));
    return false;
  }
  screen.line('notice', words.removed);
  return true;
}
