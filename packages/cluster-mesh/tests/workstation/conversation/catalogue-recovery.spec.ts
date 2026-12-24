import { expect, it, vi } from 'vitest';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { shared, until } from './broker.js';
import { wait } from './reader.js';

async function watched() {
  const link = await shared(true, 'Session', undefined, 'Studio');
  const { broker, catalogue, contract } = link;
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  const starts = vi.spyOn(catalogue, 'startWatch');
  broker.say({ t: 'watch.stop', ch: 1 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => summaries().length === 2 && broker.of('cat.snapshot.end').length === 2);
  const [emit] = starts.mock.calls[0]!;
  const original = catalogue.getProjection()!;
  function fail() {
    vi.spyOn(contract, 'planCatalogueSnapshot').mockReturnValueOnce({ partCount: 1000, totalEncodedBytes: 500_000 });
    const tooLarge = { ...original, truncatedRows: 1 };
    emit(tooLarge);
    emit(tooLarge);
    expect(broker.of('err')).toMatchObject([{ ch: 1, code: 'catalogue-too-large' }]);
    expect(starts).toHaveBeenCalledTimes(1);
  }
  return { ...link, summaries, starts, fail, recover: (truncatedRows = 0) => emit({ ...original, truncatedRows }) };
}

it.each([false, true])('restores the whole list and fresh notices once after refusal (withdrawn=%s)', async withdrawn => {
  const { broker, client, sid, where, summaries, starts, fail, recover } = await watched();
  fail();
  if (withdrawn) expect(clearShareOptIn(sid, where).ok).toBe(true);
  recover(withdrawn ? 2 : 0);
  expect(starts).toHaveBeenCalledTimes(2);
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]).toMatchObject({ totalRows: withdrawn ? 0 : 1 });
  await until(() => broker.of('x-workstation-name').length === 3 && (withdrawn || summaries().length === 3));
  await wait(80);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(broker.of('cat.snapshot.end')).toHaveLength(3);
  expect(broker.of('x-workstation-name').map(r => r.name)).toEqual(['Studio', 'Studio', 'Studio']);
  expect(summaries().map(r => r.lastLine)).toEqual(Array(withdrawn ? 2 : 3).fill('answer'));
  expect(client.getState()).toBe('ready');
});
