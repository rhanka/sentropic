import { createHash, createPrivateKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  askFollow, classifyFollowAnswer, followPublicKey, followSignedText, signFollowText,
  type FollowRequest
} from '../../src/workstation/pages-follow/question.js';

// The invented key pair of the contract vector: seed bytes 01 to 20, DER prefix, no PEM stored.
const SEED = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const privateKeyPem = createPrivateKey({
  key: Buffer.from(`302e020100300506032b657004220420${SEED}`, 'hex'), format: 'der', type: 'pkcs8'
}).export({ type: 'pkcs8', format: 'pem' }).toString();
const ORIGIN = 'https://pages.sent-tech.ca';
const ARTIFACT = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const INSTANCE = 'claude:pages-demo:0123456789ab';
const KEY = 'ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ';
const SIGNATURE = 'hACds415aLvyGYFMAuhLxYqmUPiNu_fk5F1gfvnyeN_a2gaDgWoQLDxucfiJ8SOXHSz4-5-tKp3Tra_o3pCdBQ';
const base = { origin: ORIGIN, artifactId: ARTIFACT, instance: INSTANCE, privateKeyPem, stored: 1798459140000, now: () => 1798459200000 };
const okBody = '{"state":"on","waiting":0,"latest":0,"stored":1798459140000}';

describe('the contract test vector', () => {
  it('derives the same public key, signed text and signature, character by character', () => {
    expect(followPublicKey(privateKeyPem)).toBe(KEY);
    const text = followSignedText({ origin: ORIGIN, artifactId: ARTIFACT, instance: INSTANCE, key: KEY, time: '1798459200000', stored: '1798459140000' });
    expect(text).toBe(`pages-follow-v1\nGET\n${ORIGIN}\n${ARTIFACT}\n${INSTANCE}\n${KEY}\n1798459200000\n1798459140000`);
    expect(Buffer.byteLength(text, 'utf8')).toBe(186);
    expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe('ccbf1d7a91976c48f4584786d749d9cc35e87ec0128626017f47fb69a3d6a284');
    expect(signFollowText(text, privateKeyPem)).toBe(SIGNATURE);
    expect(signFollowText(`${text}\n`, privateKeyPem)).not.toBe(SIGNATURE);
    expect(signFollowText(text.replace('1798459140000', '1798459140001'), privateKeyPem)).not.toBe(SIGNATURE);
  });

  it('changes the signature when one character changes in any line, and for the JSON string of the text', () => {
    const text = followSignedText({
      origin: ORIGIN, artifactId: ARTIFACT, instance: INSTANCE, key: KEY, time: '1798459200000', stored: '1798459140000'
    });
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const changed = lines.map((line, at) => at === index ? `X${line.slice(1)}` : line).join('\n');
      expect(signFollowText(changed, privateKeyPem)).not.toBe(SIGNATURE);
    }
    expect(signFollowText(JSON.stringify(text), privateKeyPem)).not.toBe(SIGNATURE);
  });

  it('sends the five headers once, to the follow address, with a 10 s limit', async () => {
    const seen: Parameters<FollowRequest>[0][] = [];
    const request: FollowRequest = async (input) => { seen.push(input); return { status: 200, body: okBody }; };
    await expect(askFollow({ ...base, request })).resolves.toEqual({ kind: 'ok', state: 'on', waiting: 0, latest: 0, stored: 1798459140000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${ORIGIN}/api/follow/${ARTIFACT}`);
    expect(seen[0]!.timeoutMs).toBe(10_000);
    expect(seen[0]!.headers).toEqual({
      'x-pages-follow-instance': INSTANCE, 'x-pages-follow-key': KEY, 'x-pages-follow-time': '1798459200000',
      'x-pages-follow-stored': '1798459140000', 'x-pages-follow-signature': SIGNATURE,
      'user-agent': 'sentropic-pages-follow', connection: 'close'
    });
  });
});

describe('sorting of the answers', () => {
  it('classifies every row of the contract table', () => {
    const cases: ReadonlyArray<readonly [number, string, string]> = [
      [200, '{"state":"stopped","waiting":0,"latest":0,"stored":7,"extra":true}', 'passing'],
      [200, '{"state":"on","waiting":1,"latest":7,"stored":0}', 'passing'],
      [200, '{"state":"on","waiting":0,"latest":0,"stored":179845914000}', 'passing'],
      [200, 'not json', 'passing'],
      [200, '{"state":"on","waiting":1.5,"latest":9,"stored":0}', 'passing'],
      [200, '{"state":"on","waiting":0,"latest":9,"stored":0}', 'passing'],
      [200, '{"state":"stopped","waiting":1,"latest":9,"stored":0}', 'passing'],
      [200, '{"state":"up","waiting":0,"latest":0,"stored":0}', 'passing'],
      [200, `${okBody}${' '.repeat(1100)}`, 'passing'],
      [400, '{"code":"invalid_request"}', 'invalid_request'],
      [403, '{"code":"bad_time"}', 'bad_time'],
      [403, '{"code":"bad_signature"}', 'bad_signature'],
      [403, '{}', 'wrong_site'],
      [404, '{"code":"follow_unknown"}', 'unknown'],
      [404, '{"code":"not_found"}', 'wrong_site'],
      [408, '', 'passing'], [425, '', 'passing'], [429, '', 'passing'], [500, '', 'passing'], [503, '', 'passing'],
      [302, '', 'wrong_site'], [201, okBody, 'wrong_site']
    ];
    for (const [status, body, kind] of cases) expect(classifyFollowAnswer(status, body)).toEqual(expect.objectContaining({ kind }));
    expect(classifyFollowAnswer(200, okBody)).toEqual({ kind: 'ok', state: 'on', waiting: 0, latest: 0, stored: 1798459140000 });
  });

  it('never follows a redirect, and sorts a failure or a timeout as passing', async () => {
    let calls = 0;
    const redirect: FollowRequest = async () => { calls++; return { status: 302, body: '' }; };
    await expect(askFollow({ ...base, request: redirect })).resolves.toEqual({ kind: 'wrong_site' });
    expect(calls).toBe(1);
    const down: FollowRequest = async () => { throw new Error('timed out'); };
    await expect(askFollow({ ...base, request: down })).resolves.toEqual({ kind: 'passing' });
  });

  it('answers aborted when stopped, before and during the question', async () => {
    const controller = new AbortController();
    let calls = 0;
    const hang: FollowRequest = (input) => new Promise((_resolve, reject) => {
      calls++;
      input.signal?.addEventListener('abort', () => reject(new Error('down')), { once: true });
    });
    const asking = askFollow({ ...base, signal: controller.signal, request: hang });
    controller.abort();
    await expect(asking).resolves.toEqual({ kind: 'aborted' });
    expect(calls).toBe(1);
    const stopped = new AbortController();
    stopped.abort();
    await expect(askFollow({ ...base, signal: stopped.signal, request: hang })).resolves.toEqual({ kind: 'aborted' });
    expect(calls).toBe(1);
  });

  it('refuses a malformed question before anything is sent', async () => {
    let calls = 0;
    const request: FollowRequest = async () => { calls++; return { status: 200, body: okBody }; };
    for (const patch of [
      { origin: 'http://pages.sent-tech.ca' }, { origin: `${ORIGIN}/page` }, { origin: `${ORIGIN}/` },
      { artifactId: 'not-an-artifact' }, { instance: 'claude:demo' }, { stored: 5 }, { stored: -1 }
    ]) {
      await expect(askFollow({ ...base, ...patch, request })).rejects.toThrow(/pages follow/);
    }
    expect(calls).toBe(0);
  });
});
