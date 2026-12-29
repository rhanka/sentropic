import { derived, writable } from 'svelte/store';

import type { HeaderLocale as Locale } from '@sentropic/site-header';

function browserLocale(): Locale {
  for (const language of navigator.languages) {
    const primary = language.toLowerCase().split('-')[0];
    if (primary === 'fr' || primary === 'en') return primary;
  }
  return 'fr';
}

let saved: string | null = null;
try { saved = localStorage.getItem('locale'); } catch { /* use the default */ }
const preference = writable<Locale | undefined>(saved === 'browser' ? undefined : saved === 'en' ? 'en' : 'fr');
export const languagePreference = { subscribe: preference.subscribe };
export const locale = derived(languagePreference, (current) => current ?? browserLocale());
export const translate = derived(locale, (current) => (fr: string, en: string) => current === 'fr' ? fr : en);

export function setLocale(next?: Locale) {
  preference.set(next);
  try { localStorage.setItem('locale', next ?? 'browser'); } catch { /* this visit only */ }
}
