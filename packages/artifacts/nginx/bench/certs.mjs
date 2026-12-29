// Certificates of the bench, written in DER with node:crypto: no pinned image ships openssl.
// ca.crt is the authority nginx trusts. minio is valid; wrong-ca, wrong-name and expired each break one thing.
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

function makeCert({ serial, issuerCN, issuerKey, subjectCN, subjectKey, isCA, san, days = 2 }) {
  const now = Date.now();
  const extensions = [extBC(isCA)];
  if (san) extensions.push(extSAN(san));
  const tbs = seq(
    ctx(0, intDer(Buffer.from([2]))),
    intDer(Buffer.from([serial])),
    algId(OID_SHA256_RSA),
    name(issuerCN),
    seq(utc(new Date(now - 10 * 86400e3)), utc(new Date(now + days * 86400e3))),
    name(subjectCN),
    subjectKey.export({ type: 'spki', format: 'der' }),
    ctx(3, seq(...extensions)),
  );
  const signature = cryptoSign('sha256', tbs, issuerKey);
  return seq(tbs, algId(OID_SHA256_RSA), bitString(signature));
}

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const ca = rsa(), otherCa = rsa(), leaf = rsa();
const write = (file, data) => fs.writeFileSync(path.join(out, file), data);
const authority = (cn, keys) => makeCert({ serial: 1, issuerCN: cn, issuerKey: keys.privateKey, subjectCN: cn, subjectKey: keys.publicKey, isCA: true });
function endpoint(name, serial, { issuerCN = 'bench-ca', issuer = ca, san = 'minio', days }) {
  write(`${name}.crt`, pem('CERTIFICATE', makeCert({ serial, issuerCN, issuerKey: issuer.privateKey, subjectCN: san, subjectKey: leaf.publicKey, isCA: false, san, days })));
  write(`${name}.key`, leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }));
}
write('ca.crt', pem('CERTIFICATE', authority('bench-ca', ca)));
endpoint('minio', 2, {});
endpoint('wrong-ca', 3, { issuerCN: 'other-ca', issuer: otherCa });
endpoint('wrong-name', 4, { san: 'elsewhere' });
endpoint('expired', 5, { days: -1 });
