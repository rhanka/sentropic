// Bench certificates minted in pure JS: no pinned image ships openssl, and
// node:crypto already in the bench images can build and sign X.509 DER.
// Writes ca.{crt,key}, minio.{crt,key}, badca.{crt,key}, bad.{crt,key},
// public.crt/private.key (MinIO's file names) into the output directory.
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const out = process.argv[2] || '/state/certs';
const lenBytes = (n) => {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), lenBytes(content.length), content]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const setOf = (...parts) => tlv(0x31, Buffer.concat(parts));
const oid = (b) => tlv(0x06, Buffer.from(b));
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const intDer = (b) => tlv(0x02, b);
const bitString = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
const octetString = (b) => tlv(0x04, b);
const ctx = (n, content) => tlv(0xa0 + n, content);
const boolTrue = Buffer.from([0x01, 0x01, 0xff]);
const OID_SHA256_RSA = [42, 134, 72, 134, 247, 13, 1, 1, 11];
const OID_RSA = [42, 134, 72, 134, 247, 13, 1, 1, 1];
const OID_CN = [85, 4, 3];
const OID_BC = [85, 29, 19];
const OID_SAN = [85, 29, 17];
const algId = (o) => seq(oid(o), Buffer.from([0x05, 0x00]));
const name = (cn) => seq(setOf(seq(oid(OID_CN), utf8(cn))));
const utc = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'ascii'));
};
const pem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;
const extBC = (ca) => seq(oid(OID_BC), octetString(ca ? seq(boolTrue) : seq()));
const extSAN = (dns) => seq(oid(OID_SAN), octetString(seq(tlv(0x82, Buffer.from(dns, 'ascii')))));

function makeCert({ serial, issuerCN, issuerKey, subjectCN, subjectKey, isCA, san }) {
  const now = Date.now();
  const extensions = [extBC(isCA)];
  if (san) extensions.push(extSAN(san));
  const tbs = seq(
    ctx(0, intDer(Buffer.from([2]))),
    intDer(Buffer.from([serial])),
    algId(OID_SHA256_RSA),
    name(issuerCN),
    seq(utc(new Date(now - 3600e3)), utc(new Date(now + 2 * 86400e3))),
    name(subjectCN),
    subjectKey.export({ type: 'spki', format: 'der' }),
    ctx(3, seq(...extensions)),
  );
  const signature = cryptoSign('sha256', tbs, issuerKey);
  return seq(tbs, algId(OID_SHA256_RSA), bitString(signature));
}

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const ca = rsa(); const leaf = rsa(); const badca = rsa();
const pub = (k) => k.export({ type: 'pkcs8', format: 'pem' });
const caCrt = makeCert({ serial: 1, issuerCN: 'bench-ca', issuerKey: ca.privateKey, subjectCN: 'bench-ca', subjectKey: ca.publicKey, isCA: true });
const leafCrt = makeCert({ serial: 2, issuerCN: 'bench-ca', issuerKey: ca.privateKey, subjectCN: 'minio', subjectKey: leaf.publicKey, isCA: false, san: 'minio' });
const badcaCrt = makeCert({ serial: 1, issuerCN: 'bad-ca', issuerKey: badca.privateKey, subjectCN: 'bad-ca', subjectKey: badca.publicKey, isCA: true });
const badCrt = makeCert({ serial: 2, issuerCN: 'bad-ca', issuerKey: badca.privateKey, subjectCN: 'minio', subjectKey: leaf.publicKey, isCA: false, san: 'minio' });
const w = (file, data) => fs.writeFileSync(path.join(out, file), data);
const leafPem = pem('CERTIFICATE', leafCrt);
const leafKeyPem = pub(leaf.privateKey);
w('ca.crt', pem('CERTIFICATE', caCrt)); w('ca.key', pub(ca.privateKey));
w('minio.crt', leafPem); w('minio.key', leafKeyPem);
w('badca.crt', pem('CERTIFICATE', badcaCrt)); w('badca.key', pub(badca.privateKey));
w('bad.crt', pem('CERTIFICATE', badCrt)); w('bad.key', leafKeyPem);
w('public.crt', leafPem); w('private.key', leafKeyPem);
console.log('certs written to', out, '(bench-ca, minio leaf, bad-ca leaf)');
