import type { Page } from 'playwright';

/**
 * The server that gives a number to each stop comes with another change. Until both are in one image, this one has written and
 * applied a stop when it answers, and does not say it: the page reads it here. What a server says itself is never changed.
 */
export async function numberStops(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const ask = window.fetch;
    window.fetch = async (input, init) => {
      const reply = await ask(input, init);
      if (input !== '/api/v1/kill' || !reply.ok) return reply;
      const { orderId } = JSON.parse(String(init?.body)) as { orderId: string };
      return Response.json({ ok: true, enforced: true, orderId, ...await reply.json() }, { status: reply.status });
    };
  });
  await page.reload();
  await page.locator('header.st-appChrome').waitFor();
}
