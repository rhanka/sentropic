// SPDX-License-Identifier: Apache-2.0
import { maskSecretText } from '../../../live/protected-payload.js';

/** Text without the known secret forms. A private key hides the whole text, as its body has no form of its own. */
export function masked(text: string): string {
  const result = maskSecretText(text);
  return result.privateKey ? '[masked: this text holds a private key]' : result.text;
}
