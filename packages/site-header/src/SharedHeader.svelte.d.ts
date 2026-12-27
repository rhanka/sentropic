import type { Component, Snippet } from 'svelte';
import type { MenuActionItem } from '@sentropic/design-system-svelte';
import type { User } from '@lucide/svelte';

export type HeaderLocale = 'fr' | 'en';
export type HeaderAction = MenuActionItem & { onclick: () => void };
export interface HeaderService {
  label: string;
  icon: typeof User;
  accessibleName?: string;
  count?: number;
  text?: string;
  initials?: string;
  size?: number;
  mobileBar?: boolean;
  popup?: 'dialog';
  expanded?: boolean;
  onclick?: () => void;
  items?: HeaderAction[];
}

export interface SharedHeaderProps {
  product: 'Pages' | 'Remote';
  title?: string;
  logoSrc: string;
  brandHref?: string;
  accountName?: string;
  accountEmail?: string;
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
