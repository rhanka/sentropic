import type { Component, Snippet } from 'svelte';

export type HeaderLocale = 'fr' | 'en';

export interface SharedHeaderProps {
  product: 'Pages' | 'Remote';
  logoSrc: string;
  brandHref?: string;
  accountName?: string;
  accountError?: string;
  locale: HeaderLocale;
  languagePreference?: HeaderLocale;
  onLocaleChange: (locale?: HeaderLocale) => void;
  onSignIn: () => void;
  onSignOut: () => void | Promise<void>;
  onStop?: () => void;
  stopPending?: boolean;
  services?: Snippet;
  onShare?: () => void;
}

declare const SharedHeader: Component<SharedHeaderProps>;
export default SharedHeader;
