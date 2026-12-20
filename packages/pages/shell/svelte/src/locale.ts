import { derived, writable } from 'svelte/store';

type Locale = 'fr' | 'en';

export const locale = writable<Locale>(localStorage.getItem('locale') === 'en' ? 'en' : 'fr');
export const translate = derived(locale, (current) => (fr: string, en: string) => current === 'fr' ? fr : en);

export function setLocale(next: Locale) {
  locale.set(next);
  localStorage.setItem('locale', next);
}
