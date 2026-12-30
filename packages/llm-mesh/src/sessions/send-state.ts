import type { Delivery } from './contract.js';

export type SendState = { phase: 'prepared' } | { phase: 'pressing' }
  | { phase: 'settled'; delivery: Delivery };

export interface SendStateStore {
  read(inputId: string): Promise<SendState | undefined>;
  /** Compare the phase and commit the write together in one durable transaction. */
  compareAndSet(inputId: string, expected: SendState['phase'] | undefined, next: SendState): Promise<boolean>;
}

export function createSendJournal(store: SendStateStore) {
  const uncertain = (inputId: string): Delivery => ({ inputId, disposition: 'uncertain' });
  const delivery = async (inputId: string): Promise<Delivery | undefined> => {
    const state = await store.read(inputId);
    if (state?.phase === 'pressing') return uncertain(inputId);
    if (state?.phase === 'settled') return state.delivery;
  };

  return {
    prepare: (inputId: string) => store.compareAndSet(inputId, undefined, { phase: 'prepared' }),
    beginPress: (inputId: string) => store.compareAndSet(inputId, 'prepared', { phase: 'pressing' }),
    finish: (result: Delivery) => store.compareAndSet(
      result.inputId, result.disposition === 'refused' ? 'prepared' : 'pressing',
      { phase: 'settled', delivery: result },
    ),
    delivery,
    async recover(inputId: string) {
      await store.compareAndSet(inputId, 'pressing', { phase: 'settled', delivery: uncertain(inputId) });
      return delivery(inputId);
    },
  };
}
