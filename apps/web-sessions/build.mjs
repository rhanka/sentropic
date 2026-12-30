import { createRequire } from 'node:module';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const { build, transform } = require(process.env.ESBUILD_MODULE || 'esbuild');
const { code } = await transform(await readFile('src/sites/addresses.ts', 'utf8'), { loader: 'ts', format: 'esm' });
const { sessionSites, siteByHost } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const p1 = process.env.WEB_SESSIONS_PHASE === 'p1';
const artifacts = p1 ? 'artifacts-p1' : 'artifacts';
const output = `${artifacts}/sessions-ia`;
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
manifest.version = JSON.parse(await readFile('package.json', 'utf8')).version;
manifest.optional_host_permissions = Object.entries(siteByHost)
  .filter(([, id]) => !p1 || sessionSites.includes(id)).map(([host]) => `https://${host}/*`);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await build({
  entryPoints: { panel: p1 ? 'src/panel/app.ts' : 'src/panel/p0.ts', worker: p1 ? 'src/worker/main.ts' : 'src/worker/p0.ts' },
  define: { __WEB_SESSIONS_P1__: String(p1) },
  loader: { '.html': 'text' },
  outdir: output, bundle: true, format: 'esm', platform: 'browser', target: 'chrome116',
});
await build({ entryPoints: { structure: 'src/page/structure-entry.ts', ...(p1 ? { page: 'src/page/main.ts' } : {}) },
  outdir: output, bundle: true, format: 'iife', platform: 'browser', target: 'chrome116' });
await cp('src/panel/panel.html', `${output}/panel.html`);
await cp('src/panel/panel.css', `${output}/panel.css`);
if (!p1) await cp('INSTALL-P0.fr.md', `${artifacts}/INSTALL-P0.fr.md`);
await writeFile(`${output}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(`${artifacts}/PERMISSIONS.txt`, [
  'Permissions:', ...manifest.permissions, '', 'Optional sites:', ...manifest.optional_host_permissions,
  '', 'outside addresses: none', '',
].join('\n'));
