import { test, expect } from '@playwright/test';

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
});
