// Compile-only fixture: what this package hands over is what chat-ui asks for. Neither knows the other.
import type { Voice } from '@sentropic/chat-ui/speech';
import { readAloudVoice } from '../../../ui/speech.js';

export const voice: Voice | undefined = readAloudVoice(window);
