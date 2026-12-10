<script lang="ts" module>
  import { maxReleaseBytes } from '../../../core/src/ports/profile.ts';

  export function uploadFileError(file?: File) {
    if (!file) return;
    if (file.size > maxReleaseBytes) return 'too_large';
    if (!/\.(html|zip)$/i.test(file.name)) return 'invalid_type';
  }
</script>

<script lang="ts">
  import { FileUploader } from '@sentropic/design-system-svelte';
  import { translate } from './locale.ts';

  let { files = $bindable(), busy }: { files: File[]; busy: boolean } = $props();
  const file = $derived(files[0]);
  const error = $derived(uploadFileError(file));
</script>

<FileUploader
  label={$translate('Fichier HTML ou ZIP', 'HTML or ZIP file')}
  accept=".html,.zip"
  bind:files
  items={file ? [{ file, status: busy ? 'uploading' : 'idle' }] : []}
  disabled={busy}
  triggerLabel={$translate('Choisir un fichier', 'Choose a file')}
  dropzoneLabel={$translate('ou glissez-le ici', 'or drop it here')}
  removeLabel={(name) => $translate(`Retirer ${name}`, `Remove ${name}`)}
  helperText={$translate('16 Mo maximum. Le ZIP doit contenir un index.html à la racine (120 fichiers au plus, 4 Mo par fichier).', '16 MB maximum. ZIPs need an index.html at the root (up to 120 files, 4 MB per file).')}
  errorText={error === 'too_large' ? $translate('Le fichier dépasse la limite de 16 Mo.', 'The file exceeds the 16 MB limit.')
    : error === 'invalid_type' ? $translate('Choisissez un fichier .html ou .zip.', 'Choose a .html or .zip file.') : undefined}
/>
