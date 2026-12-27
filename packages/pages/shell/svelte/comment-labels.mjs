// The pinned design-system comment components have English-only text and no label options, except the composer.
// Each entry replaces one exact piece of their source, so a new design-system version that moves one stops the build.
// `unchanged` pins a piece the entries rely on: a default wording compared at run time, or the complete list of filters.
import { fileURLToPath } from 'node:url';

const source = (name) => JSON.stringify(fileURLToPath(new URL('./src/' + name, import.meta.url)));
const t = (en, fr) => `$translate(${JSON.stringify(fr)}, ${JSON.stringify(en)})`;
const attribute = (name, en, fr, times = 1) => [`${name}="${en}"`, `${name}={${t(en, fr)}}`, times];
/** Text alone between two tags, on one line or on its own line. */
const inline = (en, fr, times = 1) => [`>${en}<`, `>{${t(en, fr)}}<`, times];
const line = (en, fr, times = 1) => [new RegExp(`(\\n\\s+)${en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\n)`, 'g'), (_, space) => `${space}{${t(en, fr)}}`, times];
const value = (en, fr, times = 1) => [JSON.stringify(en), t(en, fr), times];
const unchanged = (text) => [text, () => text, 1];
const state = (from) => [`getCommentStateLabel(${from})`, `threadStateLabel($translate, ${from})`, 1];
const anchor = (from, times = 1) => [`formatAnchorLabel(${from}`, `anchorLabel($translate, ${from}`, times];

const cluster = (list) => [
  `\`\${${list}.length} threads clustered, \${totalComments} comments\${unreadCount > 0 ? \`, \${unreadCount} unread\` : ""}, on '\${excerpt}'\``,
  (found) => `clusterLabel($translate, ${list}.length, { count: totalComments, unreadCount, excerpt }, ${found})`, 1];
const pin = (index) => {
  const options = `{
            index: ${index},
            count: totalComments,
            unreadCount,
            resolved: allResolved,
            excerpt,
          }`;
  return [`formatPinAriaLabel(${options})`, `pinLabel($translate, ${options}, formatPinAriaLabel(${options}))`, 1];
};

const components = {
  'CommentLayer.svelte': [
    cluster('entries'), cluster('items'), pin('first.index'), pin('first.order + 1'),
    anchor('first.thread.anchor', 2), anchor('session.anchor'),
    value('1 comment thread is now unattached (orphan).', 'L’endroit d’un fil est introuvable.'),
    ['`${newlyOrphaned} comment threads are now unattached (orphans).`',
      (found) => `$translate(\`L’endroit de \${newlyOrphaned} fils est introuvable.\`, ${found})`, 1],
    value('Unable to encode anchor for this selection.', 'Cet endroit ne peut pas recevoir de commentaire.'),
    value('Comment thread created.', 'Commentaire publié.'),
    attribute('aria-label', 'Discard unsaved comment draft', 'Abandonner le commentaire non publié'),
    line('You have an unsaved comment draft. Discard it and exit review mode?', 'Votre commentaire n’est pas publié. L’abandonner ?'),
    line('Keep editing', 'Continuer'), line('Discard draft', 'Abandonner'),
    attribute('aria-label', 'Comment pins', 'Repères des commentaires', 2),
    line('Choose a block in the document, or press Escape to cancel.', 'Choisissez un bloc de la page, ou appuyez sur Échap pour annuler.'),
    line('Cancel', 'Annuler'), line('Add comment', 'Ajouter un commentaire', 2),
    attribute('aria-label', 'Clustered comment threads', 'Fils regroupés', 2),
    line('This pick could not be attached. Choose another block.', 'Ce bloc ne peut pas recevoir de commentaire. Choisissez-en un autre.'),
    attribute('aria-label', 'Add comment', 'Ajouter un commentaire', 2),
    // The title and the close button of the panel are options of ThreadPanel and Drawer.
    ['      <ThreadPanel\n', `      <ThreadPanel title={${t('Comments', 'Commentaires')}}\n`, 1],
  ],
  'ThreadPanel.svelte': [
    unchanged(`    { id: "all", label: "All" },
    { id: "open", label: "Open" },
    { id: "resolved", label: "Resolved" },
    { id: "mine", label: "Mine" },
  ];`),
    unchanged('    title = "Comments",'),
    ['<span>{option.label}</span>', `<span>{option.id === "all" ? ${t('All', 'Tous')} : option.id === "open" ? ${t('Open', 'Ouverts')} : option.id === "resolved" ? ${
      t('Resolved', 'Fermés')} : ${t('Mine', 'Les miens')}}</span>`, 1],
    value('Thread resolved.', 'Fil fermé.'), value('Thread reopened.', 'Fil rouvert.'), value('Reply posted.', 'Réponse publiée.'),
    attribute('aria-label', 'Filter comment threads', 'Filtrer les fils'),
    inline('All threads', 'Tous les fils'),
    attribute('title', 'No matching threads', 'Aucun fil'),
    value('Select text or click an element in Review mode to start a thread.', 'Choisissez « Ajouter un commentaire », puis un bloc de la page.'),
    ['`No threads match the "${effectiveFilter}" filter.`', (found) => `$translate('Aucun fil ne correspond à ce filtre.', ${found})`, 1],
    state('thread.state'), anchor('thread.anchor'),
    attribute('aria-label', 'Unread', 'Non lu'),
    ['{thread.comments.length === 1 ? "comment" : "comments"}',
      `{thread.comments.length === 1 ? ${t('comment', 'commentaire')} : ${t('comments', 'commentaires')}}`, 1],
    ['{unreadTotal} unread\n', `{unreadTotal} {unreadTotal > 1 ? ${t('unread', 'non lus')} : ${t('unread', 'non lu')}}\n`, 2],
    ['{orphaned.length} unattached\n', `{orphaned.length} {${t('unattached', 'sans endroit')}}\n`, 2],
    attribute('aria-label', 'Close comments panel', 'Fermer les commentaires'),
    ['    side="bottom"\n', `    side="bottom"\n    closeLabel={${t('Close', 'Fermer')}}\n`, 1],
  ],
  'OrphanList.svelte': [
    unchanged('    heading = "No longer attached",'),
    ['<span>{heading}</span>', `<span>{heading === "No longer attached" ? ${t('No longer attached', 'Endroit introuvable')} : heading}</span>`, 1],
    attribute('title', 'No unattached threads', 'Aucun fil'),
    attribute('message', 'All comment threads are currently anchored to the document.', 'Tous les fils sont rattachés à la page.'),
    state('thread.state'), anchor('thread.anchor'),
    value('Original location removed', 'L’endroit commenté n’est plus dans la page'),
    ['aria-label={`Open thread ${thread.threadId}`}', `aria-label={${t('Open thread', 'Ouvrir le fil')} + ' ' + thread.threadId}`, 1],
    ['Open ({thread.comments.length})', `{${t('Open', 'Ouvrir')}} ({thread.comments.length})`, 1],
    line('Re-anchor', 'Rattacher'), line('Resolve', 'Fermer le fil'), line('Reopen', 'Rouvrir le fil'),
  ],
  'CommentAuthorship.svelte': [
    ['`Comment by ${author.displayLabel}, ${author.kind}, on behalf of ${sponsor.displayLabel}`',
      (found) => `$translate(\`Commentaire de \${author.displayLabel}, pour \${sponsor.displayLabel}\`, ${found})`, 1],
    ['`Comment by ${author.displayLabel}, ${author.kind}`', (found) => `$translate(\`Commentaire de \${author.displayLabel}, agent\`, ${found})`, 1],
    ['`Comment by ${author.displayLabel}`', (found) => `$translate(\`Commentaire de \${author.displayLabel}\`, ${found})`, 1],
    [' · on behalf of {sponsor.displayLabel}', ` · {${t('on behalf of', 'pour')}} {sponsor.displayLabel}`, 1],
  ],
  'CommentComposer.svelte': [
    // Defaults of its options, when the caller gives none.
    unchanged('    placeholder = "Add a comment…",'), unchanged('    label = "Comment body",'),
    unchanged('    cancelLabel = "Cancel",'), unchanged('    submitLabel = "Comment",'),
    ['{placeholder}\n', `placeholder={placeholder === "Add a comment…" ? ${t('Add a comment…', 'Votre commentaire…')} : placeholder}\n`, 1],
    ['aria-label={label}', `aria-label={label === "Comment body" ? ${t('Comment body', 'Texte du commentaire')} : label}`, 1],
    ['{cancelLabel}\n', `{cancelLabel === "Cancel" ? ${t('Cancel', 'Annuler')} : cancelLabel}\n`, 1],
    ['{submitLabel}\n', `{submitLabel === "Comment" ? ${t('Comment', 'Commenter')} : submitLabel}\n`, 1],
    value('Comment cannot be empty.', 'Écrivez un commentaire.'),
    value('Cmd/Ctrl+Enter to submit · Esc to cancel', 'Cmd/Ctrl+Entrée pour publier · Échap pour annuler'),
    value('Cmd/Ctrl+Enter to submit', 'Cmd/Ctrl+Entrée pour publier'),
  ],
  'CommentThread.svelte': [
    state('effectiveState'), anchor('thread.anchor'),
    ['toLocaleString(undefined,', 'toLocaleString($locale,', 1],
    ['aria-label={`Comment thread ${thread.threadId}`}', `aria-label={${t('Comment thread', 'Fil de commentaires')} + ' ' + thread.threadId}`, 1],
    ['Assigned to {', `{${t('Assigned to', 'Confié à')}} {`, 1],
    line('Re-anchor', 'Rattacher'), line('Resolve', 'Fermer le fil'), line('Reopen', 'Rouvrir le fil'), inline('Reopen', 'Rouvrir le fil'),
    inline('Comment resolved. Reopen to reply.', 'Fil fermé. Rouvrez-le pour répondre.'),
    attribute('placeholder', 'Reply…', 'Votre réponse…'), attribute('submitLabel', 'Reply', 'Répondre'),
    attribute('label', 'Reply to thread', 'Répondre au fil'),
    ['<span>Resolved in {', `<span>{${t('Resolved in', 'Traité dans')}} {`, 1],
    // Edit and delete. The component deletes without asking, and offers both controls on a closed thread, where the
    // server refuses them. A moderator deletes but never edits.
    [`'button[aria-label="Edit comment"]'`, `\`button[aria-label="\${${t('Edit comment', 'Modifier le commentaire')}}"]\``, 1],
    ['aria-label="Edit comment"\n                    disabled', `aria-label={${t('Edit comment', 'Modifier le commentaire')}}\n                    disabled`, 1],
    attribute('aria-label', 'Delete comment', 'Supprimer le commentaire'),
    attribute('submitLabel', 'Save', 'Enregistrer'), attribute('cancelLabel', 'Cancel', 'Annuler'),
    ['              label="Edit comment"', `              label={${t('Edit comment', 'Modifier le commentaire')}}`, 1],
    ['title={`Edited ${comment.updatedAt}`}>\n                edited',
      `title={${t('Edited', 'Modifié le')} + ' ' + formatTimestamp(comment.updatedAt!)}>\n                {${t('edited', 'modifié')}}`, 1],
    ['{#if canEditDelete && !isEditing}', '{#if canEditDelete && !isEditing && (effectiveState === "open" || canModerate)}', 1],
    ['{#if onEditComment}', '{#if onEditComment && effectiveState === "open" && canEditOrDeleteComment(comment, currentUser)}', 1],
    ['if (!onDeleteComment || pendingAction) return;', `if (!onDeleteComment || pendingAction || !window.confirm(${
      t('Permanently delete this comment? The other replies of the thread are kept.',
        'Supprimer définitivement ce commentaire ? Les autres réponses du fil sont conservées.')})) return;`, 1],
    // The composer already shows the error beside the draft.
    ['      optimisticEdits = prev;\n      mutationError = formatReviewError(err);', '      optimisticEdits = prev;', 1],
  ],
};

/** Stops the build when a component above was not in it: it moved or changed name, and its labels would stay English. */
export function requireTranslated(translated) {
  const missing = Object.keys(components).filter((name) => !translated.has(name));
  if (missing.length) throw new Error(`Recheck the comment labels after updating the design system: ${missing.join(', ')} not found`);
}

/** The source with its French labels; adds the name of the component to `translated`. */
export function translateComments(path, code, translated) {
  const [, name] = /\/@sentropic\/design-system-svelte\/dist\/([^/]+)$/.exec(path) ?? [];
  if (!name || !Object.hasOwn(components, name)) return code;
  translated.add(name);
  for (const [before, after, times] of components[name]) {
    const found = typeof before === 'string' ? code.split(before).length - 1 : [...code.matchAll(before)].length;
    if (found !== times) throw new Error(`Recheck the comment labels of ${name} after updating the design system: ${found} times ${before}`);
    code = code.replaceAll(before, typeof after === 'string' ? () => after : after);
  }
  const start = '<script lang="ts">\n';
  if (code.split(start).length !== 2) throw new Error(`Recheck the comment labels of ${name} after updating the design system.`);
  return code.replace(start, () => `${start}  import { locale, translate } from ${source('locale.ts')};
  import { anchorLabel, clusterLabel, pinLabel, threadStateLabel } from ${source('comment-labels.ts')};\n`);
}
