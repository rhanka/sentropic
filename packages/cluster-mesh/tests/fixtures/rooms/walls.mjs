// What a program can do under the options of the rules process, if a script ever got out of its realm.
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { Worker } from 'node:worker_threads';

const [, , port] = process.argv;
const tries = {
  'read a file': () => readFileSync('/etc/hostname', 'utf8'),
  'read the environment of its parent': () => readFileSync(`/proc/${process.ppid}/environ`),
  'list a folder': () => readdirSync('/'),
  'write a file': () => writeFileSync('/tmp/rooms-walls', ''),
  'start a program': () => new Promise((done, failed) => { spawn('true').on('error', failed).on('exit', done); }),
  'start a thread': () => new Worker('1', { eval: true }),
  'load native code': () => process.dlopen({ exports: {} }, '/nonexistent.node'),
  'make code from text': () => new Function('return 1')(),
  'fetch': () => fetch(`http://127.0.0.1:${port}/`),
  'look up a name': () => lookup('localhost'),
  'open a TCP connection': () => new Promise((done, failed) => { connect(Number(port), '127.0.0.1').on('error', failed).on('connect', done); }),
  'listen': () => new Promise((done, failed) => { createServer().on('error', failed).listen(0, '127.0.0.1', done); }),
  'send by UDP': () => new Promise((done, failed) => { dgram.createSocket('udp4').on('error', failed).send('x', Number(port), '127.0.0.1', (error) => (error ? failed(error) : done())); }),
};
// Some refusals come later, as an error outside the attempt.
let refuse = () => undefined;
process.on('uncaughtException', (error) => refuse(error));
for (const [name, attempt] of Object.entries(tries)) {
  let result = 'done';
  try { await Promise.race([attempt(), new Promise((_done, failed) => { refuse = failed; })]); } catch (error) { result = String(error.code ?? error.cause?.code ?? error.name); }
  process.send([name, result]);
}
process.send(['environment', Object.keys(process.env).join()], () => process.exit(0));
