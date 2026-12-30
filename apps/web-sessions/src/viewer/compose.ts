import type { Comment } from '../../../../packages/comments/src/types.js';

export function passage(page: string, sectionKey?: string) {
  const match = sectionKey && /^(\d+):(\d+)$/.exec(sectionKey);
  if (!match) return '';
  const [start, end] = [Number(match[1]), Number(match[2])];
  return end <= page.length && end > start ? page.slice(start, end).trim() : '';
}

export function composeComments(page: string, rows: readonly Pick<Comment, 'body' | 'target'>[],
  labels: { page: string; whole: string }) {
  if (!rows.length) return '';
  return [labels.page, ...rows.map(({ body, target }) => {
    const quote = passage(page, target.sectionKey);
    const anchor = quote ? quote.split('\n').map(line => `> ${line}`).join('\n') : labels.whole;
    return `${anchor}\n${body}`;
  })].join('\n\n');
}

export async function pageId(source: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
