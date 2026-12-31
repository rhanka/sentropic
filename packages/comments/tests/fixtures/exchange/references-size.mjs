// Weight of the block `document-references/1` of REFERENCES.md, with the real counts of three volumes. All words are invented.
//   node --max-old-space-size=600 --expose-gc references-size.mjs [names in B]      prints the table, about 15 s
//   node --max-old-space-size=600 references-size.mjs --write B 2 > file.json       writes one block (volume, number of languages)
// One language with a full label per place comes first, as in the blocks that were measured: near the real sizes, else the lengths below are wrong.
// "Names": concepts named by a relation or a type, without a passage in the volume. Their number was not given: 1,500 is assumed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const part = 240_000;
const show = (n) => Math.round(n).toLocaleString('en');
const mib = (n) => (n / 2 ** 20).toFixed(1);

if (process.argv[2] === '--read') {
  // What the pane does with one block: receive the parts, join, parse, keep one language. Alone in its process.
  const block = readFileSync(0, 'utf8');
  const heap = () => process.memoryUsage().heapUsed;
  const read = () => {
    const joined = Array.from({ length: Math.ceil(block.length / part) }, (_, i) => JSON.parse(JSON.stringify({ type: 'references', part: i, text: block.slice(i * part, (i + 1) * part) })).text).join('');
    const data = JSON.parse(joined);
    const say = (value) => Array.isArray(value) ? value[0] : value;
    const places = data.places.map((place) => ({ anchor: place.anchor, label: say(place.label) }));
    data.places.forEach((place, i) => { places[i].in = places[place.in]; places[i].document = data.documents[place.document]; });
    const entries = data.references.map((entry) => ({ id: entry.id, kind: entry.kind, title: say(entry.title), line: say(entry.line), text: say(entry.text), source: entry.source,
      characteristics: entry.characteristics?.map(({ name, value }) => ({ name: say(name), value: say(value) })), target: places[entry.target], passages: entry.passages?.map((at) => places[at]) }));
    data.references.forEach((entry, i) => { entries[i].type = entries[entry.type]; entries[i].links = entry.links?.map(({ word, to }) => ({ word: say(word), to: to.map((at) => entries[at]) })); });
    return entries;
  };
  // The collector runs between two turns: within one, the last result would still count.
  const clean = async () => { for (let i = 0; i < 3; i += 1) { await new Promise((done) => setTimeout(done, 5)); gc(); } return heap(); };
  const once = () => { const start = performance.now(); read(); return performance.now() - start; };
  const first = once();
  for (let i = 0; i < 4; i += 1) once();
  const before = await clean();
  let kept = read();
  const peak = heap() - before;
  const held = await clean() - before;
  console.log(JSON.stringify({ time: first, held, peak, entries: kept.length }));
  process.exit();
}

let seed = 20261230;
const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const pick = (list) => list[Math.floor(random() * list.length)];
const syllables = ['d’a be bé ca ce ché co cré da de dé di du en er é fa fi fé ga gé i in ion la le lé li lo ma me mé mi mo na ne né no nu o on ou pa pe pé pi po pré que ra re ré ri ro sa se sé si so sta su ta te té ti to tion tra tu u va ve vi è à',
  'a ab ac ad al an ar as at ba be ca ce co cu da de di do ed el en er es fa fe fi fo ga ge ha he hi ho i in ing is it la le li lo ma me mi mo na ne ni no o of on or ou pa pe pi po ra re ri ro sa se si so st ta te th ti to tra tu un us va ve wa we wi'].map((list) => list.split(' '));
const vocabulary = syllables.map((list) => Array.from({ length: 3000 }, () => Array.from({ length: 1 + Math.floor(random() * 3.4) }, () => pick(list)).join('')));
/** A text of exactly `length` code points, in one of the two languages. Frequent words come back often, as in a real text. */
function text(length, language = 0) {
  let out = '';
  while ([...out].length < length) out += (out ? ' ' : '') + vocabulary[language][Math.floor(3000 ** random()) - 1];
  return [...out].slice(0, length).join('').replace(/ $/, 'e');
}
const both = (length) => [text(length, 0), text(length, 1)];
const id = (prefix, length) => prefix + Array.from({ length: length - prefix.length }, () => pick([...'abcdefghijkmnpqrstuvwxyz23456789'])).join('');
const around = (mean) => Math.max(3, Math.round(mean * (0.4 + random() * 1.2)));
/** `total` shared between `count`, a few of them far above the others. */
function share(total, count) {
  const weights = Array.from({ length: count }, (_, i) => (i + 1) ** -0.9 * (0.5 + random()));
  const sum = weights.reduce((a, b) => a + b);
  const parts = weights.map((weight) => 1 + Math.floor((total - count) * weight / sum));
  for (let left = total - parts.reduce((a, b) => a + b), i = 0; left > 0; left -= 1, i = (i + 1) % count) parts[i] += 1;
  return parts;
}
const some = (count, size) => { const set = new Set(); while (set.size < Math.min(count, size)) set.add(Math.floor(random() * size)); return [...set].sort((a, b) => a - b); };

// Counts given by the writer. `kept`: links written in the converted block (inside the volume, 40 at most), deduced from its size.
const names = Number(process.argv[2]) || 1500;
const volumes = {
  A: { concepts: 536, images: 36, passages: 135, citations: 238, places: 5073, positions: 9935, links: 14690, outside: 4177, facts: 302, files: 28, bare: 175, kept: 5020, real: 1082227, names: 1200 },
  B: { concepts: 433, images: 68, passages: 281, citations: 293, places: 6750, positions: 12171, links: 16127, outside: 6930, facts: 425, files: 65, bare: 231, kept: 4990, real: 1223323, names },
  C: { concepts: 123, images: 4, passages: 103, citations: 24, places: 1618, positions: 3280, links: 9020, outside: 5423, facts: 163, files: 21, bare: 14, kept: 2500, real: 356785, names: 1500 },
  // The ontology as a volume, assumed: 2,500 concepts. Its text holds descriptions and relations; the block says where the three others speak of each.
  ontology: { concepts: 2500, images: 0, passages: 0, citations: 0, places: 13441, positions: 25386, links: 0, outside: 0, facts: 0, files: 0, bare: 0, names: 0, bySection: true },
};
const lengths = { anchor: 18, id: 14, label: 48, title: 25, type: 20, line: 80, text: 215, extract: 190, source: 40, word: 12, name: 18, value: 20, perSection: 14 };

function content(v) {
  const count = v.concepts + v.images + v.passages + v.citations;
  const titles = Array.from({ length: Math.ceil(v.places / lengths.perSection) }, (_, at) => both(29).map((title) => `${1 + Math.floor(at / 9)}.${1 + at % 9} ${title}`));
  const places = Array.from({ length: v.places }, (_, i) => ({ anchor: id('b-', lengths.anchor), at: Math.floor(i / lengths.perSection), first: i % lengths.perSection === 0,
    short: [`paragraphe ${i % lengths.perSection}`, `paragraph ${i % lengths.perSection}`] }));
  const passages = share(v.positions, count).map((size) => some(size, v.places));
  const links = share(Math.max(v.links, v.concepts), v.concepts);
  const words = Array.from({ length: 24 }, () => both(lengths.word));
  const list = Array.from({ length: count }, (_, i) => {
    const kind = i < v.concepts ? 'concept' : i < v.concepts + v.images ? 'image' : i < v.concepts + v.images + v.passages ? 'passage' : 'citation';
    return { kind, id: id(kind[0] + '-', lengths.id), title: both(around(kind === 'citation' ? 40 : lengths.title)), type: both(around(lengths.type)), line: both(around(lengths.line)), text: both(around(lengths.text)),
      extract: text(around(lengths.extract)), source: text(around(lengths.source)), passages: passages[(i * 7919) % count], links: v.links && kind === 'concept' ? links[(i * 7919) % v.concepts] : 0 };
  });
  return { v, titles, places, words, list, names: Array.from({ length: v.names }, () => ({ id: id('c-', lengths.id), title: both(around(lengths.title)) })) };
}

/** The blocks that were measured: one language, a full label for each place, links one by one, by id. */
function measuredForm({ v, titles, places, words, list }) {
  const each = v.kept / v.concepts;
  const label = ({ at, short }) => [...`${titles[at][0]}, ${short[0]}`.padEnd(lengths.label, 'e')].slice(0, lengths.label).join('');
  return JSON.stringify({ format: 'document-references/1', places: places.map((place) => ({ anchor: place.anchor, label: label(place) })), references: list.map((entry, i) => ({
    id: entry.id, kind: entry.kind, ...(entry.kind !== 'passage' && { title: entry.title[0] }),
    ...(entry.kind === 'concept' && { type: entry.type[0], line: entry.line[0], text: entry.text[0], links: Array.from({ length: Math.floor(each * (i + 1)) - Math.floor(each * i) }, () => ({ to: pick(list).id, word: pick(words)[0] })) }),
    ...(entry.kind === 'citation' && { ...(i >= list.length - v.citations + v.bare && { text: entry.extract }), source: { title: entry.source, page: '41' } }),
    ...((entry.kind === 'image' || entry.kind === 'passage') && { target: i }), passages: entry.passages })) });
}

/** The form of REFERENCES.md. `shown`: the languages written, [0], [1] or [0, 1]. */
function form({ v, titles, places, words, list, names }, shown) {
  const say = (texts) => shown.length > 1 ? texts : texts[shown[0]];
  const table = [];
  const sectionAt = titles.map((title, at) => table.push({ anchor: places[at * lengths.perSection].anchor, label: say(title), ...(v.bySection && { document: at % 3 }) }) - 1);
  // A passage of another volume is named by its section, once: only the ontology does it here, the counts of A, B and C do not say where a place is.
  const at = places.map((place) => v.bySection || place.first ? sectionAt[place.at] : table.push({ anchor: place.anchor, label: say(place.short), in: sectionAt[place.at] }) - 1);
  const passagesOf = (entry) => [...new Set(entry.passages.map((i) => at[i]))];
  let nextName = 0;
  const own = () => table.push({ anchor: id('o-', lengths.anchor), ...(!v.bySection && { document: 3 }) }) - 1;
  const references = list.map((entry, i) => {
    if (entry.kind === 'citation') return { id: entry.id, kind: entry.kind, title: say(entry.title), ...(i >= list.length - v.citations + v.bare && { text: entry.extract }), source: { title: entry.source, page: '41' }, passages: passagesOf(entry) };
    if (entry.kind !== 'concept') return { id: entry.id, kind: entry.kind, ...(entry.kind === 'image' && { title: say(entry.title) }), target: i, passages: passagesOf(entry) };
    if (v.bySection) return { id: entry.id, kind: entry.kind, title: say(entry.title), line: say(entry.line), target: own(), passages: passagesOf(entry) };
    const groups = new Map();
    for (let n = 0; n < entry.links; n += 1) {
      const word = words[Math.floor(24 ** random()) - 1];
      groups.set(word, (groups.get(word) ?? new Set()).add(random() < v.outside / v.links ? list.length + nextName++ % names.length : Math.floor(random() * v.concepts)));
    }
    const facts = Math.floor(v.facts / v.concepts * (i + 1)) - Math.floor(v.facts / v.concepts * i);
    return { id: entry.id, kind: entry.kind, title: say(entry.title), ...(i >= 10 && { type: i < 40 ? i % 10 : 10 + i % 30 }), line: say(entry.line), text: say(entry.text),
      ...(facts && { characteristics: Array.from({ length: facts }, () => ({ name: say(both(lengths.name)), value: say(both(lengths.value)) })) }),
      links: [...groups].map(([word, to]) => ({ word: say(word), to: [...to] })),
      ...(i < v.files && { source: { title: entry.source, link: `https://drive.google.com/file/d/${id('1', 33)}/view` } }), target: own(), passages: passagesOf(entry) };
  });
  for (const name of names) references.push({ id: name.id, kind: 'concept', title: say(name.title), target: own() });
  return JSON.stringify({ format: 'document-references/1', version: '3', ...(shown.length > 1 && { languages: ['fr', 'en'] }),
    documents: ['jardin-1', 'jardin-2', 'jardin-3', 'jardin-ontologie'].map((name, i) => ({ id: name, name: `Tome ${i}`, title: say(both(40)), address: `https://pages.example/p/0b5c1f6e-3a52-4c1d-9e0f-6d2a7b8c9d1${i}`, file: `${name}.html` })),
    places: table, references });
}

const weigh = (blocks) => blocks.reduce((sum, block) => sum + Buffer.byteLength(block), 0);
if (process.argv[2] === '--write') {
  process.stdout.write(form(content(volumes[process.argv[3]]), process.argv[4] === '2' ? [0, 1] : [0]));
} else for (const [name, v] of Object.entries(volumes)) {
  const c = content(v);
  if (v.real) console.log(`\n${name}: as measured ${show(weigh([measuredForm(c)]))} bytes, real ${show(v.real)}: ${((weigh([measuredForm(c)]) / v.real - 1) * 100).toFixed(1)} %`);
  else console.log(`\n${name}: assumed, nothing real to compare`);
  const one = form(c, [0]);
  for (const [label, blocks] of [['one language', [one]], ['two languages, one block', [form(c, [0, 1])]], ['two languages, two blocks', [one, form(c, [1])]]]) {
    const [first] = blocks;
    const { time, held, peak, entries } = JSON.parse(spawnSync(process.execPath, ['--max-old-space-size=600', '--max-semi-space-size=64', '--expose-gc', fileURLToPath(import.meta.url), '--read'], { input: first, maxBuffer: 2 ** 26 }).stdout);
    const packed = blocks.reduce((sum, block) => sum + gzipSync(block, { level: 5 }).length, 0);
    console.log(`  ${label.padEnd(26)}${show(weigh(blocks)).padStart(10)} bytes, largest block ${mib(Math.max(...blocks.map((block) => weigh([block]))))} MiB, gzip 5: ${show(packed).padStart(7)} | the pane reads ${show(first.length).padStart(9)} characters in ${Math.ceil(first.length / part)} parts, ` +
      `${time.toFixed(0)} ms here, ${mib(peak)} MiB at most, ${mib(held)} MiB after, ${show(entries)} entries`);
  }
}
