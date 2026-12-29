import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portfolioDesk } from './fixtures/portfolio/desk.ts';

test('the private record of a workstation arranges the sessions on the page, and nothing private leaves', async t => {
  const desk = portfolioDesk(t);
  const garden = desk.folder('garden');
  const [portfolioId, repoId] = ['01JGAAAAAAAAAAAAAAAAAAAAAA', '01JGBBBBBBBBBBBBBBBBBBBBBB'];
  const lead = desk.share('one', 'Water the plants', 'claude', desk.process(garden, 'conversation-one'));
  const worker = desk.share('two', 'Sharpen the tools', 'codex', desk.process(`${garden}/lanes/tools`));
  const other = desk.share('three', 'Count the boats', 'codex', desk.process(desk.folder('harbour')));
  desk.save({ version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: portfolioId, name: 'Orchard', order: 3 }],
    workspaces: [{ id: repoId, portfolioId, label: 'garden', order: 7, active: true, folder: garden,
      seats: [{ role: 'CONDUCTOR', conversationId: 'conversation-one' }] }] });
  desk.start();
  const row = (sid: string) => desk.rows().find(item => item.sid === sid);
  await desk.until('the garden has its place', () => row(lead)?.role === 'conductor' && !!row(worker)?.portfolioId);
  const place = { portfolioId, portfolioName: 'Orchard', portfolioOrder: 3, repoId, repoOrder: 7, workspaceLabel: 'garden' };
  assert.partialDeepStrictEqual(row(lead), { ...place, name: 'Water the plants' });
  assert.partialDeepStrictEqual(row(worker), { ...place, name: 'Sharpen the tools' });
  assert.deepEqual([row(worker)!.role, row(other)!.portfolioId, row(other)!.repoId], [undefined, undefined, undefined]);
  for (const label of ['Orchard', 'conductor · Water the plants', 'Sharpen the tools', 'Count the boats']) {
    await desk.until(label, () => desk.shows(label));
  }
  assert.doesNotMatch(JSON.stringify([desk.sent, desk.shown]), /conversation-one|\.workstation-|lanes|harbour/);
});
