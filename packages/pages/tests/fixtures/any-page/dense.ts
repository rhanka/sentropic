// ASCII fixtures sized in bytes. The target deliberately has no stable ID.
export function dense(kind: 'text'|'table'|'deep'|'single', bytes: number) {
  if (kind==='single') {
    const head = '<!doctype html><body><p data-target>';
    const tail = ' Morning reading.</p></body>';
    return head+'Observations taken at noon. '.repeat(Math.ceil(bytes/28)).slice(0,bytes-head.length-tail.length)+tail;
  }
  const table = kind === 'table';
  const count = table ? 5000 : bytes / 1000;
  const target = Math.floor(count * .87);
  const depth = kind === 'deep' ? 120 : 0;
  const head = '<!doctype html><head><meta charset="utf-8"><title>Local observations</title>' +
    '<style>body{font:16px/22px sans-serif}table{border-collapse:collapse}td{padding:4px}td:first-child{width:120px}</style></head><body>' +
    (table ? '<table><tbody>' : '<main>');
  const tail = table ? '</tbody></table></body>' : '</main></body>';
  const row = (i:number, text:string) => {
    const chosen = i === target;
    const attr = chosen ? ' data-target' : '';
    const title = chosen ? 'Morning observations' : 'Reading '+i;
    if (table) return '<tr><td'+attr+'>'+title+'</td><td>'+text+'</td></tr>';
    const content = '<p'+attr+'>'+title+' '+text+'</p>';
    return chosen ? '<div>'.repeat(depth)+content+'</div>'.repeat(depth) : content;
  };
  let space = bytes - head.length - tail.length;
  for (let i=0;i<count;i++) space -= row(i,'').length;
  const filler = 'Wind and temperature records for the local station. '.repeat(24);
  const content = Array.from({length:count},(_,i) => row(i,filler.slice(0,Math.floor(space/count)+(i<space%count ? 1 : 0))));
  return head+content.join('')+tail;
}
