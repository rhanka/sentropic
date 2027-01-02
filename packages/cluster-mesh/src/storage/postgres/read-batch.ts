import { StorageInvalidCommandError } from '../errors.js';
import type { PgSession, SqlResult, SqlStatement, SqlValue } from './protocol.js';

interface PendingRead {
  readonly values: readonly SqlValue[];
  resolve(result: SqlResult): void;
  reject(error: unknown): void;
}

/** The installed reader owns this session for one immutable root and grant. */
export class PgReadBatch implements PgSession {
  readonly #reads = new Map<string, Map<string, Promise<SqlResult>>>();
  readonly #pending = new Map<string, PendingRead[]>();
  readonly #flushes = new Set<Promise<void>>();
  #failure?: { error: unknown };
  #closed = false;

  constructor(private readonly session: PgSession) {}

  remember({ text, values }: SqlStatement, result: SqlResult): void {
    let memo = this.#reads.get(text);
    if (!memo) this.#reads.set(text, memo = new Map());
    const key = this.#key(values);
    if (!memo.has(key)) memo.set(key, Promise.resolve(result));
  }

  #key(values: readonly SqlValue[]) {
    return JSON.stringify(values, (_, value) => typeof value === 'bigint' ? { bigint: String(value) } : value);
  }

  execute({ text, values }: SqlStatement, orderBy = ''): Promise<SqlResult> {
    if (this.#closed) return Promise.reject(new StorageInvalidCommandError('installed read batch is closed'));
    const shape = orderBy ? JSON.stringify([text, orderBy]) : text;
    let memo = this.#reads.get(shape);
    if (!memo) this.#reads.set(shape, memo = new Map());
    const key = this.#key(values);
    const cached = memo.get(key);
    if (cached) return cached;
    const result = new Promise<SqlResult>((resolve, reject) => {
      let pending = this.#pending.get(shape);
      if (!pending) {
        this.#pending.set(shape, pending = []);
        const group = pending;
        const flush = new Promise<void>((done) => {
          setImmediate(() => {
            this.#pending.delete(shape);
            void this.#flush(text, group, orderBy).then(done);
          });
        });
        this.#flushes.add(flush);
        void flush.then(() => { this.#flushes.delete(flush); });
      }
      pending.push({ values, resolve, reject });
    });
    memo.set(key, result);
    return result;
  }

  // PostgreSQL aborts the transaction on a statement failure. A child handling
  // its own access or decoding error must never hide a failed SQL statement.
  async close() {
    this.#closed = true;
    await Promise.all(this.#flushes);
    if (this.#failure) throw this.#failure.error;
  }

  async #flush(text: string, group: readonly PendingRead[], orderBy: string) {
    try {
      if (group.length === 1) {
        group[0]!.resolve(await this.session.execute({ text, values: group[0]!.values }));
        return;
      }
      const mapGet = /^SELECT ("[A-Za-z_][A-Za-z_0-9]*"\.map_get)\(\$1::bigint, \$2\) AS value$/.exec(text);
      if (mapGet) {
        const result = await this.session.execute({
          text: `SELECT ${mapGet[1]}(root, key) AS value
            FROM unnest($1::bigint[], $2::text[]) WITH ORDINALITY AS keys(root, key, ord) ORDER BY ord`,
          values: [group.map((read) => read.values[0]!), group.map((read) => read.values[1]!)],
        });
        group.forEach((read, index) => read.resolve({ rows: [result.rows[index]!] }));
        return;
      }
      // Order-sensitive callers provide an explicit window order over the
      // projected columns. Other callers only depend on the set of rows.
      const position = orderBy ? `row_number() OVER (ORDER BY ${orderBy})` : '0::bigint';
      const values: SqlValue[] = [];
      const branches = group.map((read, index) => {
        const offset = values.length;
        const query = text.replace(/\$(\d+)/g, (_, n: string) => '$' + (offset + Number(n)));
        values.push(...read.values);
        return `(SELECT ${index} AS batch_slot, ${position} AS batch_position, result.*
          FROM (${query}) result)`;
      });
      const result = await this.session.execute({
        text: branches.join('\nUNION ALL\n') + '\nORDER BY batch_slot, batch_position',
        values,
      });
      const rows: Record<string, unknown>[][] = group.map(() => []);
      for (const { batch_slot, batch_position: _position, ...row } of result.rows)
        rows[Number(batch_slot)]!.push(row);
      group.forEach((read, index) => read.resolve({ rows: rows[index]! }));
    } catch (error) {
      this.#failure ??= { error };
      group.forEach((read) => read.reject(error));
    }
  }
}

export const executeOrderedPgRead = (session: PgSession, orderBy: string, statement: SqlStatement) =>
  session instanceof PgReadBatch ? session.execute(statement, orderBy) : session.execute(statement);
