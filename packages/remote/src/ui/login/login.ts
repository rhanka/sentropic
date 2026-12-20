import '@sentropic/design-system-elements/login';
import type { LoginProvider } from '@sentropic/design-system-elements/login';

const federation = '/api/v1/auth/federation';

async function configuredProviders(): Promise<LoginProvider[]> {
  try {
    const response = await fetch(federation + '/providers');
    if (!response.ok) return [];
    const data = await response.json();
    if (!Array.isArray(data?.providers)) return [];
    return data.providers.filter((item: unknown): item is LoginProvider =>
      typeof item === 'object' && item !== null &&
      'id' in item && typeof item.id === 'string' && /^[a-z0-9-]+$/u.test(item.id) &&
      'label' in item && typeof item.label === 'string' && item.label.trim() !== '');
  } catch {
    return [];
  }
}

// The issuer owns the passkey ceremony. Never start federation from an
// unconfigured provider or copy the authorize request into its start URL.
const screen = document.querySelector('st-login-screen')!;
const form = screen.closest('form')!;
screen.addEventListener('st-passkey', () => form.requestSubmit());
screen.addEventListener('st-provider', ({ detail }) => {
  if (!screen.providers.some(({ id }) => id === detail.id)) return;
  const query = new URLSearchParams({ continue: form.dataset.continue! });
  location.assign(federation + '/' + detail.id + '/start?' + query);
});
void configuredProviders().then((providers) => { screen.providers = providers; });
