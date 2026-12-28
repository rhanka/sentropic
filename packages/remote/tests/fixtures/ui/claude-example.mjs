/** After both Remote bundles are built, emit a standalone, offline owner preview. */
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

const { outputFiles } = await build({
  entryPoints: ['tests/fixtures/ui/claude-example.ts'], alias: { '#remote-shell': './dist/shell-test.js' },
  globalName: 'preview', format: 'iife', bundle: true, minify: true, write: false, target: 'es2022',
  define: { 'import.meta.env': 'undefined' },
});
const asset = name => readFile('dist/ui/assets/' + name);
const font = (await asset('inter.woff2')).toString('base64');
const css = (await Promise.all(['entropic', 'design-system', 'base', 'chat-code', 'pane']
  .map(name => asset(name + '.css')))).join('\n').replaceAll('/assets/inter.woff2', 'data:font/woff2;base64,' + font);

await writeFile('dist/claude-picker.html', `<!doctype html>
<html lang="fr" data-st-theme="entropic"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<title>Remote · Claude Code</title>
<style>${css}
#remote-root .st-appShell__body > st-chat-code-workspace { grid-template-columns: minmax(0,1fr); }
#remote-root #main-panel { padding: 0; gap: 0; }
nav { display: flex; gap: .5rem; padding: .5rem; align-items: center; font-size: .75rem;
  border-bottom: 1px solid var(--st-semantic-border-subtle); }
nav select, nav button { min-width: 44px; min-height: 44px; background: var(--st-semantic-surface-subtle);
  border: 0; color: inherit; padding-inline: .5rem; cursor: pointer; }
nav select { flex: 1; }
nav option { background: var(--st-semantic-surface-default); }
</style></head>
<body><nav><select></select><button id="language"></button><button id="mode"></button></nav>
<div id="remote-root"></div>
<script>${outputFiles[0].text}</script>
<script>
const search = new URLSearchParams(location.search);
const french = search.get('lang') !== 'en';
const dark = search.get('mode') === 'dark';
const state = search.get('state') || 'ready';
const label = (fr, en) => french ? fr : en;
const html = document.documentElement;
html.lang = label('fr', 'en');
html.dataset.colorMode = dark ? 'dark' : 'light';
const choose = document.querySelector('select');
choose.setAttribute('aria-label', label('État à afficher', 'Example state'));
for (const [value, fr, en] of [
  ['ready','Essayer · Sonnet 5.6','Try · Sonnet 5.6'], ['fable','Essayer · Fable 5.2','Try · Fable 5.2'],
  ['opus','Essayer · Opus 5.6','Try · Opus 5.6'],
  ['long','Nom de modèle long','Long model name'],
  ['models','Modèles','Models'], ['effort','Efforts','Efforts'], ['warning','Coût de la relecture','Reread cost'],
  ['inspect','Charger les choix','Load choices'], ['unknown','Effort inconnu','Unknown effort'],
  ['empty','Aucun effort proposé','No effort choices'], ['silent','Sans réponse','No reply'],
  ['stale','Derniers réglages connus','Last known settings'],
  ['pending','En attente (30 s)','Pending (30 s)'], ['applied','Modification appliquée','Change applied'],
  ['refused','Modification refusée','Change refused'], ['uncertain','À vérifier','Uncertain'],
  ['busy','Claude occupé','Claude busy'], ['route','Passerelle','Gateway'], ['tool','Autre outil','Another tool'],
  ['version','Version non prise en charge','Unsupported version'], ['no-guard','h2a trop ancien','Older h2a'],
  ['layout','Menu inconnu','Unfamiliar menu'], ['denied','Accès refusé','Access denied'], ['absent','Sans extension','No extension']
]) choose.add(new Option(label(fr,en), value, false, value === state));
function show(key, value) { search.set(key, value); location.search = search; }
choose.onchange = () => show('state', choose.value);
const language = document.querySelector('#language');
language.textContent = label('EN', 'FR');
language.setAttribute('aria-label', label('English', 'Français'));
language.onclick = () => show('lang', label('en', 'fr'));
const mode = document.querySelector('#mode');
mode.textContent = dark ? label('Clair','Light') : label('Sombre','Dark');
mode.onclick = () => show('mode', dark ? 'light' : 'dark');
preview.example(document.querySelector('#remote-root'), state, french);
</script></body></html>`);
