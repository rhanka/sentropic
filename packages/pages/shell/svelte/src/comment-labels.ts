import type { CommentApproval, CommentOrigin } from '../../../core/src/review/origin.ts';
import type { ReaderRow } from './reader-comments.ts';

export const commentOriginContext = Symbol('comment-origin');
export type CommentOriginView = (id: string) => ReaderRow | undefined;
export type ApproveComment = (id: string, revision: string, body: string) => Promise<'approved' | 'changed'>;
export const approveCommentContext = Symbol('approve-comment');
export const hiddenCharactersMessage = {
  fr: 'Ce texte contient des caractères invisibles. Réécrivez-le pour le valider.',
  en: 'This text contains invisible characters. Rewrite it to approve it.',
};

export function commentApprovalLabels(language: 'fr' | 'en', createdAt: string) {
  const { day, time } = commentDate(createdAt, language, true);
  return language === 'fr' ? {
    button: 'Valider',
    name: `Valider le commentaire du ${day} à ${time}`,
    help: 'Vous l’avez lu et vous le reprenez à votre compte.',
    approved: 'Texte validé.',
    changed: 'Ce texte a changé entre-temps. Relisez-le, puis validez-le.',
    failed: 'Ce texte n’a pas pu être validé. Réessayez.',
    hiddenCharacters: hiddenCharactersMessage.fr,
  } : {
    button: 'Approve',
    name: `Approve the comment of ${day} at ${time}`,
    help: 'You have read it and you stand by it.',
    approved: 'Text approved.',
    changed: 'This text changed in the meantime. Read it again, then approve it.',
    failed: 'This text could not be approved. Try again.',
    hiddenCharacters: hiddenCharactersMessage.en,
  };
}

export function commentDate(at: string, language: 'fr' | 'en', seconds = false) {
  const date = new Date(at);
  const day = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat(language, {
    hour: language === 'fr' ? '2-digit' : 'numeric', minute: '2-digit', second: seconds ? '2-digit' : undefined,
  }).format(date);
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

