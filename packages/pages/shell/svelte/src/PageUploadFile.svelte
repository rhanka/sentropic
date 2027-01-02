<script lang="ts" module>
  import { maxFileBytes, maxReleaseBytes } from '../../../core/src/ports/profile.ts';

  export function uploadFileError(file?: File) {
    if (!file) return;
    if (file.size > maxReleaseBytes) return 'too_large';
    if (!/\.(html|zip)$/i.test(file.name)) return 'invalid_type';
    // A single HTML file is one release file: the per-file cap applies.
    if (/\.html$/i.test(file.name) && file.size > maxFileBytes) return 'html_too_large';
  }
</script>

<script lang="ts">
  import { createAttachmentKey } from 'svelte/attachments';
  import { tick } from 'svelte';
  import { FileUploader } from '@sentropic/design-system-svelte';
  import { translate } from './locale.ts';

  let { files = $bindable(), busy }: { files: File[]; busy: boolean } = $props();
  const uploaderId = $props.id();
  const file = $derived(files[0]);
  const error = $derived(uploadFileError(file));

  const namePicker = {
    [createAttachmentKey()]: (field: HTMLElement) => {
      $effect(() => {
        field.querySelector('.st-fileUploader__trigger')?.setAttribute('aria-label', $translate('Choisir un fichier', 'Choose a file'));
      });
    },
  };

  async function focusFileControl(next: File[]) {
    await tick();
    const field = document.getElementById(uploaderId)?.closest('.st-fileUploader-field');
    field?.querySelector<HTMLElement>(next.length ? '.st-fileUploader__remove' : '.st-fileUploader__trigger')?.focus();
  }
</script>

<FileUploader
  id={uploaderId}
  onfiles={focusFileControl}
  label={$translate('Fichier HTML ou ZIP', 'HTML or ZIP file')}
  accept=".html,.zip"
  bind:files
  items={file ? [{ file, status: busy ? 'uploading' : 'idle' }] : []}
  disabled={busy}
  triggerLabel={$translate('Choisir', 'Choose')}
  {...namePicker}
  dropzoneLabel={$translate('ou glisse-le ici', 'or drop it here')}
  removeLabel={(name) => $translate(`Retirer ${name}`, `Remove ${name}`)}
  helperText={$translate('64 Mo maximum. Le ZIP doit contenir un index.html à la racine (120 fichiers au plus, 32 Mo par fichier).', '64 MB maximum. ZIPs need an index.html at the root (up to 120 files, 32 MB per file).')}
  errorText={error === 'too_large' ? $translate('Le fichier dépasse la limite de 64 Mo.', 'The file exceeds the 64 MB limit.')
    : error === 'html_too_large' ? $translate('Un fichier HTML seul est limité à 32 Mo. Au-delà, envoie un ZIP.', 'A single HTML file is limited to 32 MB. Use a ZIP above that.')
    : error === 'invalid_type' ? $translate('Choisis un fichier .html ou .zip.', 'Choose a .html or .zip file.') : undefined}
/>
