import { test, expect } from '@playwright/test';

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:8787';

test.describe('Public · Design-system login screen', () => {
  test.use({ storageState: undefined });

  test('should render st-login-screen and call the passkey options handler on sign-in', async ({ page }) => {
    let optionsCalls = 0;
    await page.route('**/api/v1/auth/login/options', (route) => {
      optionsCalls += 1;
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Login screen probe' }),
      });
    });

    await page.goto('/auth/login');
    const screen = page.locator('st-login-screen');
    await expect(screen).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Connexion' })).toBeVisible();
    await expect(page.getByRole('link', { name: /S'inscrire/ })).toHaveAttribute(
      'href',
      '/auth/register',
    );

    await page.getByRole('button', { name: 'Se connecter avec WebAuthn' }).click();

    await expect(screen.getByRole('alert')).not.toBeEmpty();
    expect(optionsCalls).toBe(1);
  });

  test('should render the configured GitHub provider and no unconfigured Google button', async ({ page }) => {
    const listed = await page.request.get(`${API_BASE_URL}/api/v1/auth/federation/providers`);
    expect(listed.ok()).toBe(true);
    const { providers } = (await listed.json()) as { providers: Array<{ id: string }> };
    expect(providers.map(({ id }) => id)).toContain('github');

    await page.goto('/auth/login');
    await expect(page.getByRole('button', { name: /GitHub/ })).toBeVisible();
    if (!providers.some(({ id }) => id === 'google')) {
      await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0);
    }

    const start = await page.request.get(`${API_BASE_URL}/api/v1/auth/federation/github/start`, { maxRedirects: 0 });
    expect(start.status()).toBe(302);
    const upstream = new URL(start.headers()['location']);
    expect(upstream.host).toBe('github.com');
    expect(upstream.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/auth\/federation\/github\/callback$/);
  });

  test('should serve the federation email verification screen', async ({ page }) => {
    await page.goto('/auth/federation/verify-email?provider=github');
    await expect(page.getByRole('heading', { name: 'Confirmez votre e-mail' })).toBeVisible();
    await expect(page.getByText("GitHub n'a pas transmis d'e-mail vérifié")).toBeVisible();
  });
});
