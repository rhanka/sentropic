import {
  createDefaultFetchTransport,
  createDefaultAuthUiLabels,
  createFrenchAuthUiLabels,
  type AuthUiLabels,
  type AuthUiTransport,
} from '@sentropic/auth-ui';

import { apiFetchResponse } from '$lib/api';

// BR-39m A0-bis — IdP-origin adapter for `@sentropic/auth-ui`.
//
// This is the line-by-line analog of the product `ui/`
// `src/lib/services/auth-transport.ts`, with ONE difference: the IdP serves
// these screens SAME-ORIGIN with its OIDC API, so the transport baseUrl is the
// absolute IdP auth mount `/api/v1/auth` (the IdP projects the shared `/auth`
// module there), not the product app's reverse-proxied `/auth`. Same-origin =
// the session cookie set by `@sentropic/auth-hono` is naturally first-party at
// the IdP origin (the whole point of A0-bis: clean cookies on auth.sent-tech.ca).
export const createIdpAuthTransport = (
  options: { onUnauthorized?: () => void } = {},
): AuthUiTransport =>
  createDefaultFetchTransport({
    baseUrl: '/api/v1/auth',
    // Non-throwing: the transport maps a 4xx to its closed error code itself.
    fetch: (input, init) => apiFetchResponse(input, init),
    onUnauthorized: options.onUnauthorized,
  });

// Pick the FR or EN label preset that matches the active locale (default FR).
export const resolveAuthUiLabels = (locale: string | null | undefined): AuthUiLabels => {
  const normalized = (locale ?? 'fr').toLowerCase();
  if (normalized.startsWith('fr')) {
    const unsupported = "Ce navigateur ne gère pas les clés d'accès. Ouvrez le lien dans Chrome, Edge, Firefox ou Safari, à jour.";
    return createFrenchAuthUiLabels({
      loginButton: "Se connecter avec ma clé d'accès",
      loginSupportedHint: 'Avec votre empreinte, votre visage ou le code de votre appareil.',
      loginNoAccount: 'Première visite ? Créer mon compte',
      registerTitle: 'Créer mon compte',
      registerSubtitle: "Un code par e-mail, puis une clé d'accès.",
      registerCodeVerifiedTitle: 'Adresse vérifiée.',
      registerDeviceNow: "Dernière étape : créer votre clé d'accès.",
      registerPasskeyButton: "Créer ma clé d'accès",
      registerRegistering: 'Création de la clé…',
      loginUnavailable: "Clés d'accès non disponibles ici.",
      loginUnsupportedBrowser: unsupported,
      registerUnsupportedBrowser: unsupported,
      passkeyNotSupported: unsupported,
      passkeyCancelled: "Vous avez fermé la demande de clé d'accès. Vous pouvez réessayer.",
      devicesSubtitle: "Gérez les clés d'accès enregistrées sur ce compte.",
      webauthnRegisterNotice: "Vous recevrez un code par e-mail, puis vous créerez une nouvelle clé d'accès.",
      loginRegisterNewDevice: "Créer une nouvelle clé d'accès",
    });
  }
  const unsupported = 'This browser does not support passkeys. Open the link in an up-to-date Chrome, Edge, Firefox or Safari.';
  return createDefaultAuthUiLabels({
    loginButton: 'Sign in with my passkey',
    loginSupportedHint: 'With your fingerprint, your face or your device code.',
    loginNoAccount: 'First visit? Create my account',
    registerTitle: 'Create my account',
    registerSubtitle: 'A code by e-mail, then a passkey.',
    registerCodeVerifiedTitle: 'Address verified.',
    registerDeviceNow: 'Last step: create your passkey.',
    registerPasskeyButton: 'Create my passkey',
    registerRegistering: 'Creating your passkey…',
    loginUnavailable: 'Passkeys are not available here.',
    loginUnsupportedBrowser: unsupported,
    registerUnsupportedBrowser: unsupported,
    passkeyNotSupported: unsupported,
    passkeyCancelled: 'You closed the passkey request. You can try again.',
    devicesSubtitle: 'Manage passkeys registered for this account.',
    webauthnRegisterNotice: 'You will get a code by e-mail, then create a new passkey.',
    loginRegisterNewDevice: 'Create a new passkey',
  });
};
