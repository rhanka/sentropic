// Temporary measurement, removed before the last trial: opens transfers, reads some bytes of each, then stops reading.
import http from 'node:http';
const [count, bytes] = process.argv.slice(2).map(Number);
const open = (i) => new Promise((resolve, reject) => {
  http.get({ host: 'nginx', port: 8082, path: `/file/double/flood?account=${String(i % 2).repeat(64)}`, agent: false }, (res) => {
    let size = 0;
    if (res.statusCode !== 200) return reject(new Error(String(res.statusCode)));
    return res.on('error', () => {}).on('data', (part) => { size += part.length; if (size >= bytes) { res.pause(); resolve(); } });
  }).on('error', reject);
});
const start = performance.now();
await Promise.all(Array.from({ length: count }, (_, i) => open(i)));
console.log(`stalled after ${(performance.now() - start).toFixed()} ms`);
setInterval(() => {}, 1000);
