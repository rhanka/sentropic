// SPDX-License-Identifier: Apache-2.0
/** What a terminal obeys or does not show: controls, direction, zero width, fillers, tags, half characters. */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\uffa0]|\udb40[\udd00-\uddef]/gu;

/** Untrusted text for the screen. Each hidden character is written as `<U+202E>`; line feeds and tabs stay. */
export const visible = (text: string): string => text.replace(/\r\n/g, '\n')
  .replace(HIDDEN, (character) => `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);

/** The same on one line, for a name or a cause. */
export const visibleLine = (text: string): string => visible(text).replace(/[\n\t]+/g, ' ');
