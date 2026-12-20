/**
 * Decision-dossier return flow (contracts C4–C7): the response-line grammar,
 * the closed `decision-answer` envelope validator, the C5 binding and the
 * C6.1 supersede reducer. Pure and browser-safe: this subpath imports nothing
 * outside its own modules (no `node:`, no hono, no zod), so the Focus browser
 * renderer, Track, h2a and the cluster-mesh producer all share one grammar.
 */

export type { ParsedAnswer } from './response-line.js';
export {
  decisionCodes,
  formatAnswerComment,
  formatOptionLabel,
  optionCode,
  parseResponseLine,
  responseLine,
} from './response-line.js';
