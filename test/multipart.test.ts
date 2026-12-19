/// <reference types="vite/client" />
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { convexTest } from 'convex-test'
import { GetObjectCommand, ListPartsCommand } from '@aws-sdk/client-s3'
import schema from '../convex/schema'
import { api } from '../convex/_generated/api'
import type { ComponentApi } from '../convex/_generated/component'
import { S3Storage } from '../src/client'
import { MIN_PART_SIZE, planParts, uploadMultipart } from '../src/browser'
import {
  deletePrefix,
  ensureTestBucket,
  s3,
  S3_TEST_BUCKET as bucket,
  testS3Config,
  uniquePrefix,
} from './helpers/s3'

// Integration tests against a real S3-compatible server (RustFS from `pnpm s3`).
const prefix = uniquePrefix()
const modules = import.meta.glob('../convex/**/*.ts')

function setup() {
  const t = convexTest(schema, modules)
  // Component functions are called directly here, so the app-facing `api`
  // stands in for the ComponentApi that an app would pass.
  const storage = new S3Storage(api as unknown as ComponentApi, testS3Config)
  const ctx = {
    runQuery: (ref: any, args: any) => t.query(ref, args),
    runMutation: (ref: any, args: any) => t.mutation(ref, args),
  } as any
  const getUpload = (uploadId: string) =>
    t.query(api.uploads.getUpload, { bucket, uploadId })
  return { t, storage, ctx, getUpload }
}

async function uploadExists(key: string, uploadId: string) {
  try {
    await s3.send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
    return true
  } catch (err) {
    if ((err as { name?: string }).name === 'NoSuchUpload') return false
    throw err
  }
}

beforeAll(async () => {
  await ensureTestBucket()
})

afterAll(async () => {
  await deletePrefix(prefix)
})

describe('planParts', () => {
  it('splits into parts of the requested size with a smaller last part', () => {
    const parts = planParts(12_000_000, MIN_PART_SIZE)
    expect(parts.map((p) => p.end - p.start)).toEqual([
      MIN_PART_SIZE,
      MIN_PART_SIZE,
      12_000_000 - 2 * MIN_PART_SIZE,
    ])
  })

  it('rejects parts under 5 MiB', () => {
    expect(() => planParts(10, 1024)).toThrow(/at least/)
  })

  it('grows the part size to stay within 10,000 parts', () => {
    const parts = planParts(10_000 * MIN_PART_SIZE + 1, MIN_PART_SIZE)
    expect(parts.length).toBeLessThanOrEqual(10_000)
  })
})

describe('multipart uploads', () => {
  it('uploads ~12 MB in 3 parts and reads it back byte-identical', async () => {
    const { t, storage, ctx, getUpload } = setup()
    const data = randomBytes(12_000_000)
    const key = `${prefix}big.bin`
    let uploadIdSeen = ''
    let trackedDuringUpload = false
    const progress: number[] = []

    const result = await uploadMultipart(new Blob([data]), {
      partSize: MIN_PART_SIZE,
      create: async () => {
        const created = await storage.createMultipartUpload(ctx, {
          key,
          contentType: 'application/octet-stream',
        })
        uploadIdSeen = created.uploadId
        const row = await getUpload(created.uploadId)
        trackedDuringUpload = row?.key === key
        return created
      },
      getPartUrls: (args) => storage.getMultipartPartUrls(args),
      complete: async (args) => {
        expect(args.parts.map((p) => p.partNumber)).toEqual([1, 2, 3])
        return storage.completeMultipartUpload(ctx, args)
      },
      abort: (args) => storage.abortMultipartUpload(ctx, args),
      onProgress: (p) => progress.push(p.fraction),
    })

    expect(trackedDuringUpload).toBe(true)
    expect(result).toMatchObject({
      key,
      size: data.length,
      contentType: 'application/octet-stream',
    })
    expect(progress.at(-1)).toBe(1)

    // Completing removes the upload record and records metadata.
    expect(await getUpload(uploadIdSeen)).toBeNull()
    expect(await t.query(api.lib.getMetadata, { bucket, key })).toEqual({
      bucket,
      key,
      size: data.length,
      contentType: 'application/octet-stream',
    })

    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    const body = Buffer.from(await object.Body!.transformToByteArray())
    expect(body.length).toBe(data.length)
    expect(body.equals(data)).toBe(true)
  })

  it('abort removes the upload from S3 and from the uploads table', async () => {
    const { storage, ctx, getUpload } = setup()
    const key = `${prefix}aborted.bin`
    const { uploadId } = await storage.createMultipartUpload(ctx, {
      key,
      contentType: 'application/octet-stream',
    })
    const [{ url }] = await storage.getMultipartPartUrls({
      key,
      uploadId,
      partNumbers: [1],
    })
    const res = await fetch(url, { method: 'PUT', body: randomBytes(MIN_PART_SIZE) })
    expect(res.ok).toBe(true)
    expect(res.headers.get('etag')).toBeTruthy()
    expect(await uploadExists(key, uploadId)).toBe(true)
    expect(await getUpload(uploadId)).not.toBeNull()

    await storage.abortMultipartUpload(ctx, { key, uploadId })

    expect(await uploadExists(key, uploadId)).toBe(false)
    expect(await getUpload(uploadId)).toBeNull()
    // Aborting twice is fine.
    await storage.abortMultipartUpload(ctx, { key, uploadId })
  })

  it('the browser helper aborts the upload when a part fails', async () => {
    const { storage, ctx, getUpload } = setup()
    const key = `${prefix}failing.bin`
    let created: { key: string; uploadId: string } | undefined
    let aborted = false

    await expect(
      uploadMultipart(new Blob([randomBytes(MIN_PART_SIZE + 10)]), {
        partSize: MIN_PART_SIZE,
        retries: 1,
        create: async () =>
          (created = await storage.createMultipartUpload(ctx, {
            key,
            contentType: 'application/octet-stream',
          })),
        getPartUrls: async (args) => {
          const urls = await storage.getMultipartPartUrls(args)
          // Break the signature of part 2 so S3 rejects it.
          return urls.map((u) =>
            u.partNumber === 2 ? { ...u, url: u.url.replace(/Signature=\w/, 'Signature=0') } : u,
          )
        },
        complete: () => {
          throw new Error('should not complete')
        },
        abort: async (args) => {
          aborted = true
          await storage.abortMultipartUpload(ctx, args)
        },
      }),
    ).rejects.toThrow(/Part upload failed/)

    expect(aborted).toBe(true)
    expect(await uploadExists(key, created!.uploadId)).toBe(false)
    expect(await getUpload(created!.uploadId)).toBeNull()
  })

  it('abortStaleUploads aborts only uploads older than the cutoff', async () => {
    const { storage, ctx, getUpload } = setup()
    const old = await storage.createMultipartUpload(ctx, {
      key: `${prefix}stale.bin`,
      contentType: 'application/octet-stream',
    })
    await new Promise((r) => setTimeout(r, 400))

    expect(await storage.abortStaleUploads(ctx, { olderThanMs: 60_000 })).toEqual({
      aborted: 0,
    })
    expect(await storage.listPendingUploads(ctx)).toHaveLength(1)

    const fresh = await storage.createMultipartUpload(ctx, {
      key: `${prefix}fresh.bin`,
      contentType: 'application/octet-stream',
    })
    expect(await storage.abortStaleUploads(ctx, { olderThanMs: 200 })).toEqual({
      aborted: 1,
    })
    expect(await uploadExists(old.key, old.uploadId)).toBe(false)
    expect(await getUpload(old.uploadId)).toBeNull()
    expect(await getUpload(fresh.uploadId)).not.toBeNull()

    await storage.abortMultipartUpload(ctx, fresh)
    expect(await storage.listPendingUploads(ctx)).toHaveLength(0)
  })
})
