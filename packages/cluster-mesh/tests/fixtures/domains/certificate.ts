import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isIP } from 'node:net';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length]
    : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const hex = (value: string) => Buffer.from(value, 'hex');
const time = (date: Date) => der(0x18, Buffer.from(date.toISOString().replace(/[-:T]|\.\d+/g, '')));

/** A self-signed certificate made in memory: no key is kept in the repository and no tool is needed. */
export function selfSigned(name: string, until = new Date(Date.now() + 86_400_000)) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = der(0x30, hex('06082a8648ce3d040302')); // ecdsa-with-SHA256
  const subject = der(0x30, der(0x31, der(0x30, hex('0603550403'), der(0x0c, Buffer.from('test ' + name)))));
  const alternative = isIP(name) ? der(0x87, Buffer.from(name.split('.').map(Number))) : der(0x82, Buffer.from(name));
  const body = der(0x30,
    hex('a003020102'), der(0x02, Buffer.concat([hex('01'), randomBytes(8)])), algorithm, subject,
    der(0x30, time(new Date(0)), time(until)), subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30,
      der(0x30, hex('0603551d13'), hex('0101ff'), der(0x04, hex('30030101ff'))),
      der(0x30, hex('0603551d11'), der(0x04, der(0x30, alternative))))));
  const bytes = der(0x30, body, algorithm, der(0x03, hex('00'), sign('sha256', body, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${bytes.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}
