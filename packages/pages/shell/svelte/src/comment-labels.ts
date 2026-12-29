import type { CommentApproval, CommentOrigin } from '../../../core/src/review/origin.ts';
import type { ReaderRow } from './reader-comments.ts';

export const commentOriginContext = Symbol('comment-origin');
export type CommentOriginView = (id: string) => ReaderRow | undefined;

export function commentDate(at: string, language: 'fr' | 'en') {
  const date = new Date(at);
  const day = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' }).format(date);
  return { day, time };
}

export function commentOriginLabel(
  origin: CommentOrigin | undefined, approval: CommentApproval | null | undefined,
  author: string, actorId: string, language: 'fr' | 'en', brief: boolean,
) {
  const fr = language === 'fr';
  if (origin === 'page') return;
  if (origin === 'ai') return { text: fr ? 'Écrit par une IA, pas encore validé' : 'Written by an AI, not approved yet' };
  if (origin !== 'ai_approved' || !approval) return { text: fr ? 'Origine inconnue' : 'Unknown origin' };
  const text = fr
    ? (approval.sameText ? 'Écrit par une IA, validé' : 'Écrit par une IA, modifié et validé')
    : (approval.sameText ? 'Written by an AI, approved' : 'Written by an AI, edited and approved');
  if (brief) return { text };
  const name = approval.by === actorId ? (fr ? 'vous' : 'you') : author;
  const { day, time } = commentDate(approval.at, language);
  return { text: fr ? `${text} par ${name}` : `${text} by ${name}`,
    date: fr ? `le ${day} à ${time}` : `on ${day} at ${time}` };
}

