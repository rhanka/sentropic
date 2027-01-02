<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Alert, Button, Input, Link, Modal } from '@sentropic/design-system-svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { bundleError } from '../../../core/src/ports/profile.ts';
  import { artifactPublication, pageError } from './api.ts';
  import { locale, translate } from './locale.ts';
  import ConfirmationDialog from './ConfirmationDialog.svelte';
  import PublishVersion from './PublishVersion.svelte';

  let { pageId, pageTitle = '', readOnly = false, browserUpload = false, onclose, onpublished }: {
    pageId?: string;
    pageTitle?: string;
    readOnly?: boolean;
    browserUpload?: boolean;
    onclose: () => void;
    onpublished: (url?: string, fresh?: PageSummary) => void;
  } = $props();
  const bundleErrorsFrench: Record<string, string> = {
    'A release can contain up to 120 files.': 'Une version peut contenir jusqu’à 120 fichiers.',
    'File path is outside pages-site.v2.': 'Ce chemin de fichier n’est pas accepté.',
    'File paths must be unique.': 'Chaque fichier doit avoir un chemin distinct.',
    'File type is outside pages-site.v2.': 'Ce type de fichier n’est pas accepté.',
    'A file can be up to 32 MiB.': 'Un fichier peut peser jusqu’à 32 Mo.',
    'A release can be up to 64 MiB.': 'Une version peut peser jusqu’à 64 Mo.',
    'Add index.html before publishing.': 'Ajoute un fichier index.html avant de publier.',
  };
  let title = $state('');
  let binding = '';
  let upload = $state<{ artifactId: string; pageSessionId: string; url: string; head: string | null; key: string }>();
  let assets = $state<Awaited<ReturnType<typeof artifactPublication.staged>>>();
  let history = $state<Awaited<ReturnType<typeof artifactPublication.versions>>>();
  let busy = $state(false);
  let error = $state('');
  let reverting = $state<{ target: string; head: string | null }>();
  let revertOpener: HTMLButtonElement | undefined;
  const validation = $derived(assets ? bundleError(assets.map(({ mimeType, ...asset }) => ({ ...asset, mime: mimeType })), true) : '');

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      const conflict = $translate('La version courante a changé. Rouvre la liste des versions.', 'The current version changed. Reopen version history.');
      error = pageError(cause, $translate('Impossible de terminer cette opération.', 'Could not complete this operation.'), {
        pointer_conflict: conflict, conflict,
      }, $locale);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    const id = pageId;
    if (id) void run(async () => { history = await artifactPublication.versions(id); });
  });

  function prepare(event: SubmitEvent) {
    event.preventDefault();
    void run(async () => {
      if (pageId ? !history : !title.trim()) return;
      binding ||= crypto.randomUUID();
      const artifactId = pageId ?? (await artifactPublication.ensure(title.trim(), binding)).artifactId;
      const { uploadPageUrl, pageSessionId } = await artifactPublication.uploadPage(artifactId);
      const url = new URL(uploadPageUrl);
      if (url.origin !== location.origin || url.pathname !== '/api/v1/artifacts/upload/' + pageSessionId) throw new Error();
      upload = { artifactId, pageSessionId, url: url.href, head: history?.currentReleaseId ?? null, key: crypto.randomUUID() };
    });
  }

  function review() {
    if (!upload) return;
    const { artifactId, pageSessionId } = upload;
    void run(async () => {
      assets = await artifactPublication.staged(artifactId, pageSessionId);
    });
  }

  function publish() {
    if (!upload || !assets || validation) return;
    const { artifactId, head, key } = upload;
    const files = assets;
    void run(async () => {
      const { stableUrl } = await artifactPublication.publish({
        artifactId, expectedCurrentReleaseId: head, idempotencyKey: key, assets: files,
      });
      const now = new Date().toISOString();
      onpublished(stableUrl, pageId ? undefined : { id: artifactId, title: title.trim(), createdAt: now, lastPublishedAt: now });
    });
  }

  function more() {
    if (!pageId || !history?.nextCursor) return;
    const id = pageId;
    const current = history;
    void run(async () => {
      const next = await artifactPublication.versions(id, current.nextCursor ?? undefined);
      history = { ...current, nextCursor: next.nextCursor, versions: [...current.versions, ...next.versions] };
    });
  }

  function askRevert(target: string, opener: HTMLButtonElement) {
    if (!history || busy) return;
    revertOpener = opener;
    reverting = { target, head: history.currentReleaseId };
  }

  async function cancelRevert() {
    reverting = undefined;
    await tick();
    revertOpener?.focus({ preventScroll: true });
  }

  function revert() {
    if (!pageId || !reverting) return;
    const id = pageId;
    const { target, head } = reverting;
    void cancelRevert();
    void run(async () => {
      await artifactPublication.revert(id, target, head, crypto.randomUUID());
      onpublished();
    });
  }
</script>

<Modal open class="pages-modal" title={pageId ? $translate('Versions de la page', 'Page versions') : $translate('Publier une page', 'Publish a page')}
  inert={!!reverting} aria-hidden={reverting ? true : undefined}
  closeLabel={$translate('Fermer', 'Close')} dismissible={!busy} onclose={() => { if (!busy) onclose(); }}>
  {#if error}<Alert tone="error" title={error} />{/if}
  {#if upload}
    <p>{$translate('Ouvre la page d’envoi, puis vérifie les fichiers envoyés avant de publier.', 'Open the upload page, then review the uploaded files before publishing.')}</p>
    <div class="page-actions">
      <Link href={upload.url} target="_blank" rel="noopener" aria-label={$translate('Ouvrir la page d’envoi', 'Open upload page')}>
        {$translate('Ouvrir', 'Open')}
      </Link>
      <Button variant="secondary" onclick={review} disabled={busy}>{$translate('Vérifier', 'Review')}</Button>
    </div>
    {#if assets}
      <ul>{#each assets as asset (asset.uploadId)}<li>{asset.path}</li>{/each}</ul>
      {#if validation}<Alert title={$locale === 'fr' ? bundleErrorsFrench[validation] ?? 'Vérifie les fichiers avant de publier.' : validation} />{/if}
      <Button onclick={publish} disabled={busy || !!validation}>{$translate('Publier', 'Publish')}</Button>
    {/if}
  {:else}
    {#if history?.versions.length}
      <ul>
        {#each history.versions as version (version.releaseId)}
          <li class="page-actions">
            {#if version.versionUrl}
              <Link href={version.versionUrl}>{new Date(version.createdAt).toLocaleString($locale)}</Link>
              {#if version.isCurrent}
                <span>{$translate('Version courante', 'Current version')}</span>
              {:else if !readOnly}
                <Button variant="secondary" onclick={(event) => askRevert(version.releaseId, event.currentTarget)} disabled={busy}>{$translate('Rétablir', 'Revert')}</Button>
              {/if}
            {:else}
              <span>{new Date(version.createdAt).toLocaleString()}</span>
            {/if}
          </li>
        {/each}
      </ul>
      {#if history.nextCursor}
        <Button variant="secondary" onclick={more} disabled={busy}>{$translate('Plus', 'More')}</Button>
      {/if}
    {/if}
    {#if !readOnly && browserUpload}
      <form class="field-stack" onsubmit={prepare}>
        {#if !pageId}
          <p>{$translate('Prépare la page d’envoi des fichiers.', 'Prepare the file upload page.')}</p>
          <Input label={$translate('Titre', 'Title')} bind:value={title} required maxlength={160} disabled={busy} />
        {:else}
          <p>{$translate('Prépare une version pour remplacer la version actuelle.', 'Prepare a version to replace the current one.')}</p>
        {/if}
        <Button type="submit" aria-label={pageId ? undefined : $translate('Préparer l’envoi', 'Prepare upload')}
          disabled={busy || (pageId ? !history : !title.trim())}>
          {pageId ? $translate('Remplacer', 'Replace') : $translate('Préparer', 'Prepare')}
        </Button>
      </form>
    {:else if !readOnly && pageId && history?.currentReleaseId}
      <PublishVersion {pageId} {pageTitle} expectedCurrentReleaseId={history.currentReleaseId} bind:busy
        onpublished={() => onpublished()} />
    {/if}
  {/if}
</Modal>

{#if reverting}
  <ConfirmationDialog title={$translate('Publier une copie de cette version ?', 'Publish a copy of this version?')}
    onaccept={revert} oncancel={cancelRevert} />
{/if}
