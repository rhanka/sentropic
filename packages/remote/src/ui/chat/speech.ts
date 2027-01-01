import { answerReader, spoken, type Line, type ReaderHost, type Voice } from '@sentropic/chat-ui/speech';
import type { ChatMessage } from '../ds/contract.ts';
import type { Locale } from '../i18n/text.ts';
import { markdownParts } from './markdown.ts';
import { words } from './words.ts';

export const linesOf = (text: string, locale: Locale): Line[] => spoken(markdownParts(text), locale);

/** What the shared reader needs to know of a message of Remote. */
function heard({ id, role, status, outcome, blocks }: ChatMessage, locale: () => Locale) {
  const text = blocks.filter(block => block.type === 'text').at(-1)?.text;
  return { id, lines: text ? () => linesOf(text, locale()) : undefined, answer: role !== 'assistant' ? undefined
    : status === 'processing' ? 'writing' as const : status === 'completed' && !outcome ? 'done' as const : 'failed' as const };
}

export function conversationReader(window: Window, voice: Voice | undefined, locale: () => Locale, changed: ReaderHost['changed']) {
  let shown: readonly ChatMessage[] = [];
  const reader = answerReader({ window, voice, changed,
    phrase: what => ({ text: words(locale())[what === 'waiting' ? 'asks' : 'handsFreeOn'], lang: locale() }),
    waiting: () => shown.at(-1)?.blocks.filter(block => block.type === 'permission' &&
      block.labels.title && !block.chosen && !block.outcome && (block.expiresAt ?? 0) > Date.now()).at(-1)?.id });
  return reader && { ...reader, follow(next: readonly ChatMessage[], editing: boolean) {
    shown = next;
    reader.follow(next.map(message => heard(message, locale)), editing);
  } };
}
