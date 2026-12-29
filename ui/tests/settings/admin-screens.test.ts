import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), 'src', path), 'utf8');
const locale = (name: string) => JSON.parse(read(`locales/${name}.json`));
const settings = read('routes/settings/+page.svelte');
const panel = read('lib/components/WorkspaceSettingsPanel.svelte');

describe('administration screens', () => {
  it('has no "Delete all data" action', () => {
    expect(settings).not.toContain('/admin/reset');
    for (const name of ['en', 'fr']) expect(locale(name).settings.admin).toBeUndefined();
  });

  it('shows the purge buttons to admin_app only, with a value that follows $me', () => {
    expect(settings).toContain("$: isAdminAppView = $me.data?.user?.role === 'admin_app';");
    const start = settings.indexOf("on:click={() => purgeQueue('pending')}");
    const block = settings.slice(settings.lastIndexOf('{#if ', start), settings.indexOf('{/if}', start));
    expect(block.startsWith('{#if isAdminAppView}')).toBe(true);
    expect(block.match(/purgeQueue\('(pending|processing|all)'\)/g)).toHaveLength(3);
    expect(settings.match(/on:click=\{\(\) => purgeQueue\(/g)).toHaveLength(3);
  });

  it('writes the purge result in both languages from the number of the server', () => {
    expect(settings).toContain("'settings.queue.purged', { values: { count: result.purgedCount } }");
    expect(read('lib/components/ChatWidget.svelte')).toContain("'chat.queue.purged', { values: { count: result.purgedCount } }");
    for (const [name, workspace] of [['en', 'this workspace'], ['fr', 'cet espace']]) {
      const { settings: { queue }, chat } = locale(name);
      for (const text of [queue.purged, chat.queue.purged]) expect(text).toContain('{count}');
      for (const text of [queue.purged, queue.confirmPurgePending, queue.confirmPurgeProcessing,
        queue.confirmPurgeAll, chat.queue.confirmPurgeMine]) expect(text).toContain(workspace);
    }
  });

  it('hides from a guest the workspace actions that the server refuses', () => {
    expect(read('routes/neutral/+page.svelte')).toContain('fileMenu: $isGuest ? undefined : {');
    expect(panel).toContain('showNew={!$isGuest}');
    expect(panel).toContain("ws.role === 'admin' && !$isGuest}");
    expect(panel.match(/\{#if \$isGuest\}\s*<!--[^>]*-->\s*\{:else if ws\.role === 'admin'\}/g)).toHaveLength(2);
  });
});
