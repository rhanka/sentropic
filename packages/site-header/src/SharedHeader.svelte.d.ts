import type { Component } from 'svelte';
import type { MenuActionItem } from '@sentropic/design-system-svelte';
import type { User } from '@lucide/svelte';

export type HeaderLocale = 'fr' | 'en';
export type HeaderAction = MenuActionItem & { onclick: () => void; busy?: boolean; keepOpen?: boolean; accessibleName?: string; explanation?: string };
export interface HeaderService {
  label: string;
  icon: typeof User;
  accessibleName?: string;
  count?: number;
  text?: string;
  initials?: string;
  size?: number;
  mobileBar?: boolean;
  phoneOnly?: boolean;
  indicator?: string;
  panelId?: string;
  popup?: 'dialog';
  expanded?: boolean;
  pressed?: boolean;
  tooltip?: string;
  keyShortcuts?: string;
  pin?: boolean;
  onclick?: (event?: MouseEvent) => void;
  items?: HeaderAction[];
  itemGroup?: { label: string; items: HeaderAction[] };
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
  services?: HeaderService[];
}

export interface HeaderControls {
  closeMenus(): void;
  closeTopMenu(): boolean;
  restoreAccount(reopen: boolean): void;
}
declare const SharedHeader: Component<SharedHeaderProps, HeaderControls>;
export default SharedHeader;
