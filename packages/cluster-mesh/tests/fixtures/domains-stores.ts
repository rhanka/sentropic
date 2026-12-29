import { describe } from 'vitest';
import type { DomainsStore } from '../../src/domains/contract.js';
import { createMemoryDomainsStore } from '../../src/domains/memory.js';

/** Runs the same suite on each store. */
export const onEachStore = (title: string, suite: (make: () => DomainsStore) => void): void => {
  describe(`${title} (memory)`, () => suite(createMemoryDomainsStore));
};
