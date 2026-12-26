import { messages } from '../../../src/ui/i18n/messages.ts';

type Lang = 'en' | 'fr';

/**
 * The texts of a screen that come from the other language: a whole message of any length, or a
 * part of at least two words inside a longer line, for the lines that join several messages.
 */
export function foreignTexts(lang: Lang): (seen: readonly string[]) => string[] {
  const own = Object.values(messages).map((message): string => message[lang]);
  const other = Object.values(messages).map((message): string => message[lang === 'fr' ? 'en' : 'fr']);
  const whole = new Set(other.filter((text) => !own.includes(text)));
  // A value stands between two parts: `Next try in {seconds} s.`
  const parts = [...whole].flatMap((text) => text.split(/\{\w+\}/)).map((part) => part.trim())
    .filter((part) => /\p{L}{2,}\P{L}+\p{L}{2,}/u.test(part) && !own.some((text) => text.includes(part)));
  return (seen) => seen.filter((text) => whole.has(text) || parts.some((part) => text.includes(part)));
}
