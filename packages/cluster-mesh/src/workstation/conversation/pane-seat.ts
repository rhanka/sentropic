import { stat } from 'node:fs/promises';

/** Keep only local directory identities. No account lookup, persisted mapping or wire identifier. */
export class SeatRanks {
  readonly #ranks = new Map<string, number>();

  async rank(directory: string) {
    const info = await stat(directory, { bigint: true }).catch(() => undefined);
    if (!info?.isDirectory()) return;
    const key = [info.dev, info.ino, info.birthtimeNs].join(':');
    const rank = this.#ranks.get(key) ?? this.#ranks.size + 1;
    this.#ranks.set(key, rank);
    return rank;
  }
}

// Watch reconnects in one workstation process retain the same ranks.
export const seats = new SeatRanks();
