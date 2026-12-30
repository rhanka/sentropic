import './p0.js';
import { call } from './client.js';
import { showSessions } from './sessions.js';
import { showSites } from './sites.js';
import { language } from './text.js';

document.documentElement.lang = language;
const main = document.querySelector('main')!;
showSites(main);
showSessions(main, () => {});
setInterval(() => { void call({ action: 'ping' }).catch(() => undefined); }, 25_000);
