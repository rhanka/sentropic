import type { SpeechCapabilities } from './capabilities.js';
import { speechVoices } from './voice.js';

/** Each entry qualifies a full engine tuple. STT/TTS engines need no chat profile. */
export type SpeechEngineCatalogue = readonly SpeechCapabilities[];

/** The engines that a page can open. Engine qualification adds the others later. */
export const speechEngineCatalogue: SpeechEngineCatalogue = speechVoices.map(({ capabilities }) => capabilities);

/** Return all adapters, revisions and placements; never choose an implicit default. */
export const getModelSpeechCapabilities = (
  providerId: string,
  modelId: string,
  catalogue: SpeechEngineCatalogue = speechEngineCatalogue,
): readonly SpeechCapabilities[] => catalogue.filter((entry) =>
  entry.binding.providerId === providerId && entry.binding.modelId === modelId);
