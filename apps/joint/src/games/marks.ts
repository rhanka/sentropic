import { ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';

export const marksPrefix = 'adults/';
export type Marks = {
  check(): Promise<void>;
  list(): AsyncIterable<string>;
  put(key: string): Promise<void>;
};

export function bucketMarks(client: S3Client, bucket: string): Marks {
  return {
    async check() {
      await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: marksPrefix, MaxKeys: 1 }),
        { abortSignal: AbortSignal.timeout(3_000) });
    },
    async *list() {
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: marksPrefix, ContinuationToken: token,
        }), { abortSignal: AbortSignal.timeout(3_000) });
        for (const entry of page.Contents ?? []) {
          if (!entry.Key) throw new Error('Invalid Games erasure mark');
          yield entry.Key;
        }
        const next = page.NextContinuationToken;
        if (page.IsTruncated && (!next || next === token)) throw new Error('Incomplete Games erasure mark listing');
        token = page.IsTruncated ? next : undefined;
      } while (token);
    },
    async put(key) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: '' }),
        { abortSignal: AbortSignal.timeout(3_000) });
    },
  };
}
