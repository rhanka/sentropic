<script lang="ts">
  import { Alert, Button, Input } from '@sentropic/design-system-svelte';
  import { sitePages } from './api.ts';
  import { locale, translate } from './locale.ts';
  import PageUploadFile, { uploadFileError } from './PageUploadFile.svelte';

  let { pageId, pageTitle, expectedCurrentReleaseId, busy = $bindable(false), onpublished }: {
    pageId: string;
    pageTitle: string;
    expectedCurrentReleaseId?: string;
    busy?: boolean;
    onpublished: () => void;
  } = $props();
  let title = $state('');
  let files = $state<File[]>([]);
  let error = $state('');
  const file = $derived(files[0]);
  const fileError = $derived(uploadFileError(file));
  const publication = $derived({ file, title: title.trim(), key: crypto.randomUUID() });

  async function publish(event: SubmitEvent) {
    event.preventDefault();
    const { file, title, key } = publication;
    if (busy || !file || fileError) return;
    busy = true;
    error = '';
    try {
      await sitePages.publish(title, file, key, { pageId, expectedCurrentReleaseId }, $locale);
      onpublished();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : $translate('Impossible de publier la nouvelle version.', 'The new version could not be published.');
    } finally {
      busy = false;
    }
  }
</script>

<form class="field-stack" onsubmit={publish}>
  <Input label={$translate('Nouveau titre (facultatif)', 'New title (optional)')} placeholder={pageTitle} bind:value={title}
    maxlength={expectedCurrentReleaseId ? 160 : 200} disabled={busy} />
  <PageUploadFile bind:files {busy} />
  {#if error}<Alert tone="error" title={error} />{/if}
  <Button type="submit" disabled={busy || !file || !!fileError}>{$translate('Publier la version', 'Publish version')}</Button>
</form>
