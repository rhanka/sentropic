import { assetMime, bundleError } from '../../../core/src/ports/profile.ts';
import type { Asset } from '../../../core/src/ports/pages.ts';

const form = document.querySelector('form')!;
const input = document.querySelector('input')!;
const status = document.querySelector('output')!;

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const files = Array.from(input.files ?? []);
  if (!files.length) return;
  const submit = document.querySelector('button')!;
  submit.disabled = true;
  try {
    const staged = await fetch(location.pathname, { headers: { Accept: 'application/json' } });
    if (!staged.ok) throw new Error('Upload could not be opened.');
    const manifest = new Map<string, Asset>((await staged.json() as Asset[]).map((asset) => [asset.path, asset]));
    const additions = files.map((file) => ({ path: file.name, size: file.size, mime: assetMime(file.name) }));
    for (const asset of additions) manifest.set(asset.path, asset);
    const error = bundleError([...manifest.values()], false);
    if (error) throw new Error(error);
    for (const [index, file] of files.entries()) {
      const put = await fetch(`${location.pathname}?path=${encodeURIComponent(file.name)}`, {
        method: 'PUT', headers: { 'Content-Type': additions[index].mime }, body: file,
      });
      if (!put.ok) throw new Error('Upload failed.');
    }
    status.textContent = 'Uploaded ' + files.map((file) => file.name).join(', ');
    input.value = '';
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Upload failed.';
  } finally {
    submit.disabled = false;
  }
});
