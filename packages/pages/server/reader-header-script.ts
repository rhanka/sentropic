import { readFileSync } from 'node:fs';

export function readerHeaderScript(site: string, assets?: string) {
  // Use the same browser build in source servers and in the bundled instance worker.
  const script = readFileSync(assets ? assets + '/reader-header.js' : new URL('../dist/reader-header.js', import.meta.url), 'utf8');
  return `<script>((pagesParentOrigin)=>{${script}\n})(${JSON.stringify(new URL(site).origin)});</script>`;
}
