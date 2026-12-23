import { preferredLocale, setText, t } from '../i18n/text.ts';
import { STEP_UP_CHANNEL_NAME_R3, STEP_UP_DONE_MESSAGE } from './port.ts';
import type { StepUpBroadcastChannel, StepUpDoneMessage } from './port.ts';

export interface StepUpDoneOptions {
  readonly channelName?: string;
  readonly createChannel?: (name: string) => Pick<StepUpBroadcastChannel, 'postMessage' | 'close'> | null;
  readonly closeWindow?: () => void;
  readonly statusElement?: HTMLElement | null;
}

function defaultCreateChannel(name: string): Pick<StepUpBroadcastChannel, 'postMessage' | 'close'> | null {
  if (typeof BroadcastChannel !== 'function') return null;
  try {
    return new BroadcastChannel(name);
  } catch {
    return null;
  }
}

function defaultCloseWindow(): void {
  if (typeof window !== 'undefined' && typeof window.close === 'function') {
    try { window.close(); } catch { /* ignore */ }
  }
}

/**
 * `/auth/step-up/done`: posts `{ type: 'remote-step-up-done' }` on the same-origin
 * `BroadcastChannel('remote-step-up')` — a pure UI wake-up carrying no identifier and no
 * trust — then closes itself.
 */
export function announceStepUpDone(options: StepUpDoneOptions = {}): StepUpDoneMessage {
  const message: StepUpDoneMessage = { type: STEP_UP_DONE_MESSAGE };
  const channel = (options.createChannel ?? defaultCreateChannel)(options.channelName ?? STEP_UP_CHANNEL_NAME_R3);
  if (channel) {
    try {
      channel.postMessage(message);
    } finally {
      try { channel.close(); } catch { /* ignore */ }
    }
  }
  if (options.statusElement) {
    setText(options.statusElement, 'stepUp.done.status');
  }
  (options.closeWindow ?? defaultCloseWindow)();
  return message;
}

if (typeof document !== 'undefined' && document.getElementById('step-up-done')) {
  document.documentElement.lang = preferredLocale(window);
  setText(document.querySelector('h1')!, 'stepUp.done.title');
  document.title = `${t(document, 'stepUp.done.title')} — Sentropic Remote`;
  announceStepUpDone({ statusElement: document.getElementById('step-up-done-status') });
}
