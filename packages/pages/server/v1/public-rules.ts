// What a version may not hold when everyone can open it. The files are read, never executed, and no address is opened.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { TEXT_MIME_RE } from '@sentropic/artifacts/server/mime';
import { createTextScan, OversizedTagError, type Patterns, readMarkup, readText } from './public-scan.ts';

/** To raise with each change of a rule: the open pages are then checked again. */
export const rulesRevision = 2;
export type Verdict = 'ok' | 'refused' | 'bad';
const reasonCodes = ['password_field', 'card_field', 'program_link', 'leaves_page', 'hidden_code', 'secret', 'too_large',
  'collects', 'administrator', 'not_checked'] as const;
export type ReasonCode = typeof reasonCodes[number];
export const isReasonCode = (code: string): code is ReasonCode => (reasonCodes as readonly string[]).includes(code);
export type Reason = { code: ReasonCode; path?: string; line?: number; maxMiB?: number; detail?: 'markup_limit' };
export type VersionFile = { path: string; mimeType: string; size: number; read(): Promise<Uint8Array> };

/** A receiver is another site named to receive data. */
type Finding = ReasonCode | 'receiver';
const maxReasons = 20;
/** A text inside a text inside a text. Deeper, nobody can tell what the browser shows. */
const maxDepth = 3;
const maxParts = 2048;
const maxPartText = 256 * 1024;

// The parts of the patterns. Each repetition has a limit, and each pattern starts only at the beginning of a run of characters.
const raw = String.raw;
const pattern = (source: string) => new RegExp(source, 'gi');
const quote = raw`\\{0,3}["'\x60]`;
const set = raw`(?:${quote})?\s{0,20}(?:[:=](?!=)|,)\s{0,20}`;
const globalLocation = raw`(?<![\w$.])(?:window|document|self|top|parent|globalThis)\s{0,9}(?:\.\s{0,9}location|\[\s{0,9}["'\x60]location["'\x60]\s{0,9}\])`;
const place = raw`(?:${globalLocation}|(?<![\w$.])location)`;
// A bare assignment in the middle of a script can also declare a parameter or a class field.
const locationTarget = raw`(?:${place}\s{0,9}\.\s{0,9}href|${globalLocation}|(?<=(?:^|\0)\s{0,20})location)`;
const card = raw`cc-?(?:number|num|exp|csc)|card[-_ ]?(?:number|num|exp)|credit[-_ ]?card|cvv2?|cvc2?|num[ée]ro de (?:la )?carte`;

const masked = pattern(raw`(?<![\w-])(?:-webkit-text-security|text-security|webkitTextSecurity)${set}(?:${quote})?(?:disc|circle|square)`);
/** The end of the name of a program to install. */
const program = raw`\.(?:exe|msix?|appx|dmg|pkg|deb|rpm|apk|ipa|bat|cmd|ps1|vbs|scr|jar|hta|iso|appimage)`;
const programFile = new RegExp(raw`${program}$`, 'i');
const programAddress = new RegExp(raw`${program}(?=$|[?#&])|^data:application/(?:x-ms|x-dosexec|vnd\.microsoft\.portable|vnd\.android\.package|x-apple-disk|java-archive|hta)`, 'i');
const textTypesByExtension = new Map([
  ['html', 'text/html'], ['htm', 'text/html'], ['shtml', 'text/html'], ['shtm', 'text/html'],
  ['xhtml', 'application/xhtml+xml'], ['xht', 'application/xhtml+xml'], ['svg', 'image/svg+xml'], ['xml', 'application/xml'],
  ['xsl', 'application/xslt+xml'], ['xslt', 'application/xslt+xml'],
  ['js', 'text/javascript'], ['mjs', 'text/javascript'], ['cjs', 'text/javascript'],
  ['css', 'text/css'], ['json', 'application/json'], ['map', 'application/json'], ['txt', 'text/plain'],
]);
const textType = (mime: string) => mime === 'text/html' ? 'html' : mime === 'text/xsl' || mime.endsWith('xml') ? 'xml'
  : /(?:java|ecma)script$/.test(mime) ? 'script' : mime === 'text/css' ? 'style' : 'text';
type TextType = ReturnType<typeof textType>;

function textTypes({ path, mimeType }: VersionFile) {
  const types = new Set<TextType>();
  const mime = mimeType.split(';', 1)[0].trim().toLowerCase();
  const extension = textTypesByExtension.get(/\.([^.\/]+)$/.exec(path)?.[1].toLowerCase() ?? '');
  if (TEXT_MIME_RE.test(mime)) types.add(textType(mime));
  if (extension) types.add(textType(extension));
  return types;
}
const shell = raw`\|\s{0,9}(?:sudo\s{1,9})?(?:ba|z)?sh(?![\w-])`;
/** A command that hides what it does. */
const encoded: Patterns<Finding> = [
  [pattern(raw`(?<![\w-])(?:powershell|pwsh)(?:\.exe)?\s[^\n]{0,200}?[-/]e(?:nc|ncodedcommand|c)?\s{1,9}["']?[a-z0-9+/]{16}`), 'program_link'],
  [pattern(raw`(?<![\w-])base64\s{1,9}(?:-d|--decode)(?![\w-])[^\n|]{0,120}${shell}`), 'program_link'],
];

const decoder = (url: boolean) => raw`(?<![\w$])(?:atob|unescape|fromCharCode|fromCodePoint${url ? '' : '|decodeURIComponent'})(?![\w$])`;
const codeCalls = raw`(?<![\w$])(?:eval|Function|document\s{0,9}\.\s{0,9}write(?:ln)?|insertAdjacentHTML|createContextualFragment)\s{0,9}\([^;\n{}>]{0,120}?`;
const timers = raw`(?<![\w$])(?:setTimeout|setInterval)\s{0,9}\(\s{0,9}`;
const assigns = (target: string) => raw`${target}\s{0,9}\+?=(?!=)\s{0,9}`;
const decodePrefix = raw`(?:(?:window|String)\s{0,9}\.\s{0,9})?`;
const markupSink = raw`(?:${codeCalls}|${assigns(raw`\.\s{0,9}(?:innerHTML|outerHTML|srcdoc)`)})`;
const addressSink = raw`(?:(?<![\w$])import\s{0,9}\(\s{0,9}|${assigns(locationTarget)})`;
const heldThen = (sink: string, url: boolean) => pattern(raw`(?<![\w$.])(?<held>[\w$]{1,60})\s{0,9}=\s{0,9}${decodePrefix}${decoder(url)}[^{}\0]{0,200}?(?:${sink})(?<![\w$])\k<held>(?![\w$])`);
const hidden: Patterns<Finding> = [
  [pattern(raw`(?:${markupSink}|${timers})${decodePrefix}${decoder(false)}`), 'hidden_code'],
  [pattern(raw`${addressSink}${decodePrefix}${decoder(true)}`), 'hidden_code'],
  [heldThen(raw`${markupSink}|${timers}(?=\k<held>\s{0,9}[,)])`, false), 'hidden_code'],
  [heldThen(addressSink, true), 'hidden_code'],
];

/** An address of another site, written in full. The names kept for examples receive nothing. */
const octet = raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const exampleHost = raw`(?:(?:[\w.-]{0,80}\.)?(?:localhost|example(?:\.(?:com|org|net))?|test|invalid)\.?|127(?:\.${octet}){3}|\[::1\])`;
const example = raw`${exampleHost}(?::\d{1,5})?(?=$|[/?#"'\x60\\])`;
const remote = raw`\s{0,9}["'\x60](?:(?:https?|wss?):)?//(?!${example})`;
const webAddress = /^(?:https?:)?[\\/]{2}/i;
const localHost = new RegExp(raw`^${exampleHost}$`, 'i');
function remoteAddress(value: string) {
  if (!webAddress.test(value)) return false;
  try { return !localHost.test(new URL(value, 'https://localhost').hostname); }
  catch { return true; }
}
/** Navigation only counts when it names a complete literal web address. */
const siteLiteral = raw`\s{0,20}(?<urlQuote>["'\x60])(?:https?:)?//(?!${example})[^"'\x60\n$]{1,500}\k<urlQuote>(?!\s{0,20}\+)`;
const cardName = raw`(?:name|id|placeholder)${set}${quote}[^"'\x60\n]{0,40}(?:${card})(?![a-z])`;
const receivers: Patterns<Finding> = [
  [pattern(raw`(?<![\w$])(?:sendBeacon|WebSocket|post)\s{0,9}\(${remote}`), 'receiver'],
  [pattern(raw`(?<![\w$])open\s{0,9}\(\s{0,9}["'\x60](?:POST|PUT|PATCH)["'\x60]\s{0,9},${remote}`), 'receiver'],
  [pattern(raw`(?<![\w$])fetch\s{0,9}\(${remote}[^;\0]{0,400}?(?<![\w$])(?:body\s{0,9}[:,}]|method["']?\s{0,9}:\s{0,9}["'\x60](?:POST|PUT|PATCH))`), 'receiver'],
  [pattern(raw`(?<![\w$])(?:form)?action(?:\s{0,9}=(?!=)|["'\x60]\s{0,9},)${remote}`), 'receiver'],
  [pattern(raw`(?:${locationTarget}\s{0,9}=|${place}\s{0,9}\.\s{0,9}(?:assign|replace)\s{0,9}\()${remote}[^"'\x60\n$]{0,200}(?:["'\x60]\s{0,9}\+|\$\{)`), 'receiver'],
];

const command = raw`(?:\b(?:mshta|powershell|pwsh|cmd|certutil|bitsadmin|rundll32|regsvr32|osascript)(?:\.exe)?\s{1,9}["']?(?:[-/]|https?:)|\b(?:curl|wget)\s[^"'\x60\n|]{0,200}${shell})`;
const copyValue = raw`(?<copyQuote>["'\x60])[^"'\x60\n]{0,80}?${command}[^"'\x60\n]{0,200}\k<copyQuote>`;
const click = raw`(?:onclick["']?\s{0,9}[:=]|addEventListener\s{0,9}\(\s{0,9}["']click["']\s{0,9},)[^;\n]{0,55}`;
const copyCall = raw`clipboard\s{0,9}\??\.\s{0,9}writeText`;
const clipboard: Patterns<Finding> = [
  [pattern(raw`\b${copyCall}(?<!${click}${copyCall})\s{0,9}\(\s{0,9}${copyValue}`), 'program_link'],
  [pattern(raw`\b(?:textContent|innerText)\s{0,9}=\s{0,9}(?<shownQuote>["'\x60])(?<shown>[^"'\x60\n]{0,240})\k<shownQuote>\s{0,9};\s{0,9}[^;\n]{0,40}?${click}${copyCall}\s{0,9}\(\s{0,9}(?!(?<sameQuote>["'\x60])\k<shown>\k<sameQuote>)${copyValue}`), 'program_link'],
  [pattern(raw`\bclipboardData\s{0,9}\.\s{0,9}setData\s{0,9}\(\s{0,9}["']text(?:\/plain)?["']\s{0,9},\s{0,9}${copyValue}`), 'program_link'],
  [pattern(raw`\.value\s{0,9}=\s{0,9}${copyValue}[^}\n]{0,100}?\bexecCommand\s{0,9}\(\s{0,9}["']copy["']`), 'program_link'],
];

const scriptPatterns: Patterns<Finding> = [
  ...hidden, ...receivers,
  ...encoded,
  [pattern(raw`(?:/|\b(?:href|download)${set}${quote})[\w.%-]{1,200}${program}(?=["'\x60?#])`), 'program_link'],
  ...clipboard,
  [pattern(raw`(?<![\w$[])type(?:(?:${quote})?\s{0,20}(?:[:=](?!=)\s{0,20}${quote}|=)|${quote}\s{0,20},\s{0,20}${quote})password(?![\w-])`), 'password_field'],
  [pattern(raw`(?<![\w-])(?:one-time-code|current-password|new-password)(?![\w-])`), 'password_field'],
  [masked, 'password_field'],
  [pattern(raw`(?<![\w$])autocomplete${set}${quote}(?:[\w-]{1,40}\s{1,9}){0,4}cc-[\w-]{1,30}(?![\w-])`), 'card_field'],
  [pattern(raw`(?:<input\b[^<>\n]{0,200}?|\(\s{0,9}${quote}input${quote}\s{0,9},\s{0,9}\{[^{}\n]{0,200}?)${cardName}`), 'card_field'],
  [pattern(raw`${locationTarget}\s{0,20}=(?!=)${siteLiteral}`), 'leaves_page'],
  [pattern(raw`${place}\s{0,20}\.\s{0,20}(?:assign|replace)\s{0,20}\(${siteLiteral}`), 'leaves_page'],
  [pattern(raw`(?<![\w$.])(?:window\s{0,9}\.\s{0,9})?navigation\s{0,9}\.\s{0,9}navigate\s{0,9}\(${siteLiteral}`), 'leaves_page'],
];
const stylePatterns: Patterns<Finding> = [[masked, 'password_field']];
/** JSON and plain text: the last part of an address too. */
const dataPatterns: Patterns<Finding> = [...encoded, [pattern(raw`/[^\s"'\x60<>/\\]{1,200}${program}(?=["'\x60?#\s<>])`), 'program_link']];

const secretWords = /(?:^|\s)(?:one-time-code|current-password|new-password)(?:\s|$)/i;
const cardFill = /(?:^|\s)cc-[\w-]{1,30}(?:\s|$)/i;
const cardWords = new RegExp(raw`(?<![a-z])(?:${card})(?![a-z])`, 'i');
const untyped = new Set(['checkbox', 'radio', 'hidden', 'submit', 'button', 'reset', 'image', 'range', 'color', 'file']);
/** The browser ignores these characters inside an address. */
const address = (value: string) => value.replace(/[\t\n\r]/g, '').trim();
const anotherSite = (value: string) => /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(address(value));

/** A browser follows the mark at the start of a file before the declared encoding. */
const decode = (bytes: Uint8Array) => new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
  bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8').decode(bytes);

type Findings = { file(path: string): (finding: Finding, line: number | (() => number)) => void };

function tagFindings(name: string, attributes: ReadonlyMap<string, string>, note: (finding: Finding) => void) {
  const of = (attribute: string) => attributes.get(attribute) ?? '';
  const type = of('type').trim().toLowerCase();
  if (type === 'password' || secretWords.test(of('autocomplete'))) note('password_field');
  if ((name === 'input' && !untyped.has(type)) || name === 'textarea' || name === 'select') {
    if (['name', 'id', 'placeholder', 'aria-label', 'autocomplete'].some((attribute) => cardWords.test(of(attribute))) ||
      cardFill.test(of('autocomplete'))) note('card_field');
  }
  if (['href', 'xlink:href', 'src', 'data', 'action', 'formaction', 'download'].some((attribute) => programAddress.test(address(of(attribute))))) note('program_link');
  if ((name === 'form' && remoteAddress(address(of('action')))) || remoteAddress(address(of('formaction')))) note('receiver');
  if (name === 'meta' && of('http-equiv').trim().toLowerCase() === 'refresh' &&
      anotherSite(of('content').replace(/^[\s\d.]*[;,\s]*(?:url\s*=\s*)?["']?/i, ''))) note('leaves_page');
}

async function checkText(path: string, type: TextType, text: string, findings: Findings, signal?: AbortSignal) {
  const note = findings.file(path);
  const markup = type === 'html' || type === 'xml';
  const scans = { script: createTextScan(scriptPatterns, note), style: createTextScan(stylePatterns, note),
    text: createTextScan(markup ? encoded : dataPatterns, note) };
  if (type === 'script' || type === 'style' || type === 'text') await readText(text, scans[type], 1, signal);
  // What an attribute or a text holds is read after the file that holds it, in pieces too.
  type Part = { kind: 'html' | 'script' | 'style'; text: string; line: number; depth: number };
  const parts: (Part | undefined)[] = markup ? [{ kind: 'html', text, line: 1, depth: 0 }] : [];
  let queued = text.length;
  let read = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    parts[index] = undefined;
    queued -= part.text.length;
    const { depth } = part;
    // Many small parts are read in one turn, a long one pauses by itself.
    if ((read += part.text.length) > 64 * 1024) { read = 0; await nextTurn(); }
    const later = (kind: Part['kind'], held: string, line: number) => {
      if (depth >= maxDepth) note('hidden_code', line);
      else {
        queued += held.length;
        if (parts.length >= maxParts || queued > maxPartText) throw new OversizedTagError(line - part.line + 1);
        parts.push({ kind, text: held, line, depth: depth + 1 });
      }
    };
    if (part.kind !== 'html') {
      await readText(part.text, scans[part.kind], part.line, signal);
      scans[part.kind].separate();
      continue;
    }
    let baseSeen = false;
    let outsideBase = false;
    let relativeForm: number | undefined;
    await readMarkup(part.text, {
      tag(name, attributes, line) {
        if (name === 'base' && !baseSeen && attributes.has('href')) {
          baseSeen = true;
          outsideBase = remoteAddress(address(attributes.get('href')!));
        }
        const decodedUrl = (body: string) => {
          try { return decodeURIComponent(body); }
          catch { note('hidden_code', line); return body; }
        };
        const scanValue = (kind: 'style' | 'script', value: string) => {
          if (value.length > 4096) later(kind, value, line);
          else { scans[kind].add(value, line); scans[kind].separate(); }
        };
        const animatedUrl = (name === 'set' || name === 'animate') &&
          /^(?:href|xlink:href|src|data|action|formaction)$/i.test(attributes.get('attributename')?.trim() ?? '');
        for (const [key, value] of attributes) {
          const source = name === 'script' && (key === 'src' || key === 'href' || key === 'xlink:href');
          const embedded = (key === 'src' && (name === 'iframe' || name === 'frame' || name === 'embed')) ||
            (key === 'data' && name === 'object');
          const form = key === 'formaction' || (name === 'form' && key === 'action');
          const url = source || form || value.includes(':') ? address(value) : value;
          if (source && /^(?:data|blob):/i.test(url)) {
            note('hidden_code', line);
            const comma = url.indexOf(',');
            if (/^data:/i.test(url) && comma !== -1 && !/;base64$/i.test(url.slice(0, comma))) {
              later('script', decodedUrl(url.slice(comma + 1)), line);
            }
          }
          if (embedded && /^blob:/i.test(url)) note('hidden_code', line);
          if (embedded && /^data:(?:text\/html|(?:text|application)\/xml|application\/xhtml\+xml|image\/svg\+xml)[;,]/i.test(url)) {
            const comma = url.indexOf(',');
            if (comma < 0 || /;base64\s*$/i.test(url.slice(0, comma))) note('hidden_code', line);
            else later('html', decodedUrl(url.slice(comma + 1)), line);
          }
          if (form && url && !anotherSite(url)) relativeForm ??= line;
          if (/^javascript:/i.test(url)) scanValue('script', decodedUrl(url.slice('javascript:'.length)));
          else if (key.startsWith('on')) scanValue('script', value);
          else if (key === 'style') scanValue(key, value);
          else if (key === 'srcdoc') later('html', value, line);
        }
        if (animatedUrl) {
          for (const value of [attributes.get('from'), attributes.get('to'), ...(attributes.get('values')?.split(';') ?? [])]) {
            if (!value) continue;
            const url = address(value);
            if (programAddress.test(url)) note('program_link', line);
            if (/^javascript:/i.test(url)) scanValue('script', decodedUrl(url.slice('javascript:'.length)));
          }
        }
        tagFindings(name, attributes, (finding) => note(finding, line));
      },
      text(inside, chars, line) { scans[inside === 'script' || inside === 'style' ? inside : 'text'].add(chars, line); },
      close(inside) { if (inside === 'script' || inside === 'style') scans[inside].separate(); },
      again: (html, line) => { if (/<[a-z]/i.test(html)) later('html', html, line); },
      unclear: (line) => note('hidden_code', line),
    }, { xml: type === 'xml' && depth === 0, line: part.line, signal });
    if (outsideBase && relativeForm !== undefined) note('receiver', relativeForm);
  }
  for (const scan of Object.values(scans)) scan.end();
}

/** The verdict of a version. A failure of `read` is thrown: nothing is known then. */
export async function checkVersion(files: readonly VersionFile[], { maxTextMiB, signal }: { maxTextMiB: number; signal?: AbortSignal }): Promise<{ verdict: Verdict; reasons: Reason[] }> {
  const reasons = new Map<string, Reason>();
  const add = (code: ReasonCode, path: string, more: Omit<Reason, 'code' | 'path'> = {}) => {
    reasons.set(`${code} ${path}`, { code, path, ...more });
  };
  // Kept apart from the reasons, whose number is limited: the field and the address may be in two files.
  let asks = false;
  let receiver: Pick<Reason, 'path' | 'line'> | undefined;
  const findings: Findings = { file: (path) => {
    return function note(finding, line) {
      const at = () => typeof line === 'number' ? line : line();
      if (finding === 'receiver') {
        receiver ??= { path, line: at() };
        return;
      }
      if (finding === 'password_field' || finding === 'card_field') asks = true;
      // The first of each kind in a file. Its line is only looked for when it is kept.
      if (reasons.size < maxReasons && !reasons.has(`${finding} ${path}`)) add(finding, path, { line: at() });
    };
  } };
  for (const { path } of files) if (reasons.size < maxReasons && programFile.test(path)) add('program_link', path, { line: 1 });
  const texts = files.map((file) => ({ file, types: textTypes(file) })).filter(({ types }) => types.size > 0);
  const limit = maxTextMiB * 1024 * 1024;
  const tooLarge = () => ({ verdict: 'refused' as const, reasons: [{ code: 'too_large' as const, maxMiB: maxTextMiB }] });
  if (texts.reduce((sum, { file }) => sum + file.size, 0) > limit) return tooLarge();
  let bytesRead = 0;
  for (const { file, types } of texts) {
    signal?.throwIfAborted();
    const bytes = await file.read();
    bytesRead += bytes.byteLength;
    if (bytesRead > limit) return tooLarge();
    const text = decode(bytes);
    try {
      for (const type of types) await checkText(file.path, type, text, findings, signal);
    } catch (cause) {
      if (!(cause instanceof OversizedTagError)) throw cause;
      add('too_large', file.path, { line: cause.line, detail: 'markup_limit' });
    }
  }
  if (asks && receiver) return { verdict: 'bad', reasons: [{ code: 'collects' as const, ...receiver }, ...reasons.values()].slice(0, maxReasons) };
  return { verdict: reasons.size ? 'refused' : 'ok', reasons: [...reasons.values()] };
}
