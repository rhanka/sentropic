import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cmIdentityUnitOfWork,
  cmRequestReadOptions,
  runCmIdentityRead,
  withCmIdentityTransaction,
  type CmIdentityTransaction,
} from '../../../src/services/identity/cm-transaction';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('../../../src/db/client', () => ({ pool: { connect } }));

const serializationFailure = () => Object.assign(new Error('Concurrent writer'), { code: '40001' });
const read = (tx: CmIdentityTransaction) =>
  tx.hostTransaction.query<{ id: string }>('SELECT id FROM workspaces');

function mockHost(select: () => Promise<{ rows: Array<{ id: string }> }>) {
  const transactions: Array<{ queries: string[]; release: ReturnType<typeof vi.fn> }> = [];
  const timeouts: number[] = [];
  connect.mockImplementation(async () => {
    const transaction = { queries: [] as string[], release: vi.fn() };
    transactions.push(transaction);
    return {
      release: transaction.release,
      async query(statement: string | { text: string }, values?: string[]) {
        const sql = typeof statement === 'string' ? statement : statement.text;
        transaction.queries.push(sql);
        if (sql.startsWith('SELECT set_config')) timeouts.push(Number(values?.[0]));
        if (sql === 'SELECT id FROM workspaces') return select();
        return { command: sql };
      },
    };
  });
  return { transactions, timeouts };
}

describe('CM identity read retries', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    connect.mockReset();
  });

  it.each([
    ['direct SQLSTATE', (cause: Error) => cause],
    ['wrapped SQLSTATE', (cause: Error) => new Error('Query failed', { cause })],
  ] as const)('waits for contention to clear before opening a fresh read transaction (%s)', async (_, wrap) => {
    const writerFinishesAt = Date.now() + 15;
    const aborted = wrap(serializationFailure());
    const { transactions, timeouts } = mockHost(async () => {
      if (Date.now() < writerFinishesAt) throw aborted;
      return { rows: [{ id: 'workspace' }] };
    });

    const result = runCmIdentityRead(read);
    const completion = result.catch(error => error);
    await vi.advanceTimersByTimeAsync(19);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].queries.at(-1)).toBe('ROLLBACK');
    expect(transactions[0].release).toHaveBeenCalledWith(aborted);

    await vi.advanceTimersByTimeAsync(1);
    await expect(completion).resolves.toEqual({ rows: [{ id: 'workspace' }] });
    expect(transactions).toHaveLength(2);
    expect(transactions[1].queries[0]).toBe('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY');
    expect(transactions[1].queries.at(-1)).toBe('COMMIT');
    expect(timeouts).toEqual([10_000, 9_980]);
  });

  it('propagates the final serialization error after three attempts', async () => {
    const failures = Array.from({ length: 3 }, () => serializationFailure());
    const select = vi.fn(async () => { throw new Error('Unexpected fourth read'); });
    for (const failure of failures) select.mockRejectedValueOnce(failure);
    const { transactions } = mockHost(select);

    const rejection = expect(runCmIdentityRead(read)).rejects.toBe(failures[2]);
    await vi.runAllTimersAsync();
    await rejection;
    expect(transactions).toHaveLength(3);
    expect(transactions.map(tx => tx.queries.at(-1))).toEqual(['ROLLBACK', 'ROLLBACK', 'ROLLBACK']);
  });

  it('propagates the failure when the next backoff would exceed the read deadline', async () => {
    const aborted = serializationFailure();
    const { transactions } = mockHost(async () => {
      await new Promise(resolve => setTimeout(resolve, 9_985));
      throw aborted;
    });

    const startedAt = Date.now();
    const rejection = expect(runCmIdentityRead(read)).rejects.toBe(aborted);
    await vi.runAllTimersAsync();
    await rejection;
    expect(Date.now() - startedAt).toBe(9_985);
    expect(transactions).toHaveLength(1);
  });

  it('propagates a non-serialization error on the first attempt', async () => {
    const failure = Object.assign(new Error('Invalid query'), { code: '42703' });
    const { transactions } = mockHost(async () => { throw failure; });

    await expect(runCmIdentityRead(read)).rejects.toBe(failure);
    expect(transactions).toHaveLength(1);
  });

  it('leaves retries to the owner of an already-bound transaction', async () => {
    const aborted = serializationFailure();
    const { transactions } = mockHost(async () => { throw aborted; });
    const operation = vi.fn(read);
    const result = cmIdentityUnitOfWork.run({ ...cmRequestReadOptions, maxAttempts: 1 }, tx =>
      withCmIdentityTransaction(tx, () => runCmIdentityRead(operation)));

    await expect(result).rejects.toBe(aborted);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].queries.at(-1)).toBe('ROLLBACK');
  });
});
