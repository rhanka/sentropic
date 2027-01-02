import type { SiteActor } from '../ports.ts';
import { fields } from '../../core/src/review/anchor.ts';
import { commentCreateLimit, commentCreateRate, targetStatuses, type ArtifactCommentInput } from '../comments/artifact-create.ts';
import { commentIdPattern, declaredRoles } from '../comments/artifact-create-targets.ts';
import { hasHiddenChars } from '../comments/export.ts';
import { isUuid, refusal, uuid, type CommentsToolDeps, type CommentsToolOutcome } from './comments-tool.ts';
import type { DomainLanguage } from './domain-messages.ts';

export const COMMENTS_CREATE_TOOL_NAME = 'artifacts_comments_create';
const idPattern = new RegExp(commentIdPattern);

export function commentsCreateTool(language: DomainLanguage) {
  return {
    name: COMMENTS_CREATE_TOOL_NAME,
    description: language === 'fr'
      ? `Crée de 1 à ${commentCreateLimit} commentaires attribués à l’IA sur une page dont le compte est propriétaire. ` +
        'Sans target, le commentaire porte sur toute la page. Pour cibler un élément du HTML statique publié, ' +
        'donnez son id HTML unique, son rôle et son texte normalisé tels que le lecteur les compare. ' +
        'Sur une page avec des styles ou des scripts, target.mode=declared confie le placement au lecteur. ' +
        'Un commentaire dont le repère est introuvable reste dans la liste. ' +
        `Limite de ${commentCreateRate} appels par compte et par minute, par instance. Réutilisez la même clé pour rejouer le même lot.`
      : `Create 1 to ${commentCreateLimit} AI-attributed comments on a page owned by the account. ` +
        'Omit target for a whole-page comment. For an element in static published HTML, supply its unique HTML id, ' +
        'role and normalized text as compared by the reader. ' +
        'On a page with stylesheets or scripts, set target.mode to declared to let the reader place the pin. ' +
        'A comment whose anchor cannot be found stays in the list. ' +
        `Limit of ${commentCreateRate} calls per account per minute, per instance. Reuse the key to retry the same batch.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['artifactId', 'idempotencyKey', 'comments'],
      properties: {
        artifactId: { type: 'string', pattern: uuid },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 256 },
        comments: { type: 'array', minItems: 1, maxItems: commentCreateLimit, items: {
          type: 'object', additionalProperties: false, required: ['text'], properties: {
            text: { type: 'string', minLength: 1, maxLength: 8192,
              description: language === 'fr' ? 'Texte du commentaire, 8192 octets UTF-8 au maximum.' : 'Comment text, up to 8192 UTF-8 bytes.' },
            target: { type: 'object', additionalProperties: false, required: ['id', 'role', 'text'], properties: {
              id: { type: 'string', pattern: commentIdPattern },
              role: { type: 'string', minLength: 1, maxLength: 48 },
              text: { type: 'string', maxLength: 256 },
              mode: { type: 'string', enum: ['declared'] },
            }, if: { required: ['mode'] }, then: { properties: { role: { enum: [...declaredRoles] } } } },
          },
        } },
      } },
    outputSchema: { type: 'object', required: ['items'], properties: {
      items: { type: 'array', items: { type: 'object', required: ['threadId', 'commentId', 'targetStatus'],
        properties: { threadId: { type: 'string' }, commentId: { type: 'string' },
          targetStatus: { type: 'string', enum: targetStatuses, description: language === 'fr'
            ? 'Page entière (page), repère vérifié (verified) ou placement confié au lecteur (declared).'
            : 'Whole page (page), server-verified anchor (verified), or placement left to the reader (declared).' },
        } }, },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  } as const;
}

const messages = {
  target_not_found: ['No element matches this id, role and text in the published version.', 'Aucun élément de la version publiée ne correspond à cet identifiant, ce rôle et ce texte.'],
  target_ambiguous: ['This HTML id occurs more than once in the published version.', 'Cet identifiant HTML apparaît plusieurs fois dans la version publiée.'],
  target_unverifiable: ['This element cannot be verified in the static published HTML.', 'Cet élément ne peut pas être vérifié dans le HTML statique publié.'],
  invalid_target: ['The declared anchor has an unsupported role or invalid text.', 'Le repère déclaré contient un rôle non pris en charge ou un texte invalide.'],
  page_changed: ['The page changed. Read the published version and check your targets.', 'La page a changé. Lisez la version publiée et vérifiez vos cibles.'],
  conflict: ['This key conflicts with an existing write. Retry the identical batch after a concurrent write.', 'Cette clé entre en conflit avec une écriture existante. Après une écriture simultanée, rejouez le lot à l’identique.'],
  not_found: ['Page not found.', 'Page introuvable.'],
} as const;

export async function runCommentsCreate(raw: unknown, actor: SiteActor, deps: CommentsToolDeps,
  language: DomainLanguage): Promise<CommentsToolOutcome> {
  const denied = (code: string, extra: object = {}) => ({ ok: false as const, body: { code, ...extra } });
  const invalid = (field: string) => denied('invalid_request', { field });
  if (!fields(raw, ['artifactId', 'idempotencyKey', 'comments'])) return invalid('arguments');
  const { artifactId, idempotencyKey, comments } = raw;
  if (!isUuid(artifactId)) return invalid('artifactId');
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 256) return invalid('idempotencyKey');
  if (!Array.isArray(comments) || comments.length < 1 || comments.length > commentCreateLimit) return invalid('comments');
  const input: ArtifactCommentInput[] = [];
  for (const [index, item] of comments.entries()) {
    if (!fields(item, ['text'], ['target'])) return invalid(`comments[${index}]`);
    const { text, target } = item;
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8192) return invalid(`comments[${index}].text`);
    if (hasHiddenChars(text)) return denied('hidden_characters', { index });
    if (target === undefined) { input.push({ text }); continue; }
    if (!fields(target, ['id', 'role', 'text'], ['mode']) || typeof target.id !== 'string' || !idPattern.test(target.id) ||
        typeof target.role !== 'string' || !target.role.trim() || target.role.length > 48 ||
        typeof target.text !== 'string' || target.text.length > 256 ||
        (target.mode !== undefined && target.mode !== 'declared')) return invalid(`comments[${index}].target`);
    input.push({ text, target: { id: target.id, role: target.role, text: target.text,
      ...(target.mode === 'declared' && { mode: target.mode }) } });
  }
  const { comments: service } = deps;
  if (!service?.enabled || !service.createArtifactComments) return denied('comments_unavailable', { retryable: false });
  const refused = await refusal(artifactId, deps);
  if (refused) return refused;
  try {
    const result = await service.createArtifactComments(actor, artifactId, { idempotencyKey, comments: input }, deps.signal);
    if (result.ok) return { ok: true, body: { items: result.items } };
    const { code } = result;
    if (code === 'rate_limited' || code === 'comments_busy') return denied(code, { retryAfter: code === 'rate_limited' ? 60 : 5 });
    return denied(code, { ...('index' in result && { index: result.index }), message: messages[code][language === 'fr' ? 1 : 0] });
  } catch {
    return denied('comments_unavailable', { retryable: true });
  }
}
