import type { Page } from 'playwright-core';

// The frame can be visible while the first listing is pending. Only a successful
// listing names the count, so wait for it before advancing the reader clock.
export function waitForEmptyComments(page: Page) {
  return page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', exact: true }).waitFor();
}
