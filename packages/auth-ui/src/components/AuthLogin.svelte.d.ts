import type { SvelteComponent } from 'svelte';
import type {
  AuthUiError,
  AuthUiFederationProvider,
  AuthUiLabels,
  AuthUiSession,
  AuthUiTransport,
} from '../contracts.js';

export interface PasskeyPresentation {
  logoSrc: string;
  message: string;
  actionLabel: string;
  optionsLabel: string;
}

export interface AuthLoginProps {
  transport: AuthUiTransport;
  labels?: Partial<AuthUiLabels>;
  onLoggedIn: (session: AuthUiSession) => void | Promise<void>;
  onLostDevice?: () => void;
  onError?: (error: AuthUiError) => void;
  /**
   * BR-39r L4 — OIDC `login_hint`: optional email hint forwarded to the authentication-options
   * request so the IdP can scope the passkey challenge to a known user (advisory; discoverable login
   * still works). Mirrors the `presetEmail` prop in `AuthLogin.svelte`.
   */
  presetEmail?: string;
  /**
   * BR-39e Lot 6 (D17) — optional social/enterprise providers rendered as DS-styled redirect
   * buttons below the passkey login. Empty/absent → no federation UI (legacy hosts unaffected).
   */
  federationProviders?: AuthUiFederationProvider[];
  /**
   * Per-client policy: show the one-click e-mail magic-link sign-in form as primary flow.
   */
  magicLinkSignIn?: boolean;
  /**
   * Opt-in: start the passkey ceremony once on mount (WebAuthn supported and
   * `magicLinkSignIn` false) instead of waiting for a tap on the passkey button.
   * At most one automatic attempt per OAuth continuation per tab (sessionStorage
   * marker); on failure or cancellation the screen and its button stay available
   * and no further automatic attempt is made. Defaults to false.
   * Mirrors the `autoStartPasskey` prop in `AuthLogin.svelte`.
   */
  autoStartPasskey?: boolean;
  /** Optional centered, branded passkey screen. */
  passkeyPresentation?: PasskeyPresentation;
  /** Sealed OAuth `continue` parameter forwarded to the magic-link request endpoint. */
  oauthContinuation?: string;
  /** Relative `returnUrl` parameter forwarded when no `continue` is present. */
  returnUrl?: string;
  /** Sign-up link of the design-system login screen. Defaults to `/auth/register`. */
  registerHref?: string;
  /** Screen language. Defaults to the document language. */
  locale?: 'fr' | 'en';
}

declare class AuthLogin extends SvelteComponent<
  AuthLoginProps,
  Record<string, never>,
  { 'register-new-device': Record<string, never> }
> {}
export default AuthLogin;
