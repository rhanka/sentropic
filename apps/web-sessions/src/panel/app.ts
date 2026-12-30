import './p0.js';
import { call, element } from './client.js';
import { showPages } from './pages.js';
import { sessionPanel } from './session.js';
import { showSessions } from './sessions.js';
import { showSites } from './sites.js';
import { language } from './text.js';

document.documentElement.lang = language;
const main = document.querySelector('main')!;
const bar = element('div');
const detail = element('section');
const pages = element('div');
main.prepend(bar);
showSites(main);
showSessions(main, sessionPanel(detail, bar, showPages(pages)));
main.append(detail, pages);
setInterval(() => { void call({ action: 'ping' }).catch(() => undefined); }, 25_000);
