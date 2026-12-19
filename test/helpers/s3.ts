// Shared setup for integration tests that talk to a real S3-compatible server.
// Locally, start one with `pnpm s3` (RustFS on http://localhost:9000); CI does
// the same. Point the tests elsewhere with S3_TEST_ENDPOINT.

import { randomBytes } from 'node:crypto'
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import type { S3Config } from '../../src/client'

export const S3_TEST_ENDPOINT =
  process.env.S3_TEST_ENDPOINT ?? 'http://localhost:9000'
export const S3_TEST_BUCKET = 'convex-s3-test'

/** Config for `new S3Storage(...)` pointing at the test bucket. */
export const testS3Config: S3Config = {
  bucket: S3_TEST_BUCKET,
  region: 'us-east-1',
  accessKeyId: 'rustfsadmin',
  secretAccessKey: 'rustfsadmin',
  endpoint: S3_TEST_ENDPOINT,
  publicBaseUrl: `${S3_TEST_ENDPOINT}/${S3_TEST_BUCKET}`,
}

/** A plain SDK client, for checking what actually landed in the bucket. */
export const s3 = new S3Client({
  region: testS3Config.region,
  endpoint: S3_TEST_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: testS3Config.accessKeyId!,
    secretAccessKey: testS3Config.secretAccessKey!,
  },
})

/** A key prefix unique to this run, so parallel runs don't collide. */
export function uniquePrefix(): string {
  return `test-${randomBytes(6).toString('hex')}/`
}

/** Creates the test bucket if it's missing. Fails clearly if S3 isn't up. */
export async function ensureTestBucket(): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: S3_TEST_BUCKET }))
    return
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode
    if (status !== 404) {
      throw new Error(
        `Can't reach S3 at ${S3_TEST_ENDPOINT} (${String(err)}). ` +
          'Start the local server with `pnpm s3`, or set S3_TEST_ENDPOINT.',
      )
    }
  }
  try {
    await s3.send(new CreateBucketCommand({ Bucket: S3_TEST_BUCKET }))
  } catch (err) {
    // Another test file or run may have created it in the meantime.
    const name = (err as { name?: string }).name
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
      throw err
    }
  }
}

/** Deletes every object under `prefix` in the test bucket. */
export async function deletePrefix(prefix: string): Promise<void> {
  let token: string | undefined
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: S3_TEST_BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    )
    const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }))
    if (keys.length > 0) {
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: S3_TEST_BUCKET,
          Delete: { Objects: keys },
        }),
      )
    }
    token = page.NextContinuationToken
  } while (token)
}
