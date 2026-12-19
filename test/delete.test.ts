/// <reference types="vite/client" />
import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { convexTest } from 'convex-test'
import { beforeAll, describe, expect, test } from 'vitest'
import { api } from '../convex/_generated/api'
import type { ComponentApi } from '../convex/_generated/component'
import schema from '../convex/schema'
import { S3Storage } from '../src/client'

// Integration tests against a real S3-compatible server: start one with
// `pnpm s3` (RustFS on localhost:9000) or point S3_TEST_ENDPOINT elsewhere.
const endpoint = process.env.S3_TEST_ENDPOINT ?? 'http://localhost:9000'
const bucket = 'convex-s3-test'
const credentials = { accessKeyId: 'rustfsadmin', secretAccessKey: 'rustfsadmin' }
const prefix = `test-${crypto.randomUUID().slice(0, 8)}/`

const s3 = new S3Client({
  region: 'us-east-1',
  endpoint,
  forcePathStyle: true,
  credentials,
})

const modules = import.meta.glob('../convex/**/*.ts')

function setup() {
  const t = convexTest(schema, modules)
  // S3Storage only needs runQuery/runMutation/runAction; route them to convex-test.
  const ctx = {
    runQuery: (ref: any, args: any) => t.query(ref, args),
    runMutation: (ref: any, args: any) => t.mutation(ref, args),
    runAction: (ref: any, args: any) => t.action(ref, args),
  } as any
  const storage = new S3Storage(api as unknown as ComponentApi, {
    bucket,
    region: 'us-east-1',
    ...credentials,
    endpoint,
    publicBaseUrl: `${endpoint}/${bucket}`,
  })
  return { t, ctx, storage }
}

async function put(key: string, body: string, contentType = 'text/plain') {
  await s3.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
  )
}

async function existsInS3(key: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    return true
  } catch (err: any) {
    if (err?.$metadata?.httpStatusCode === 404) return false
    throw err
  }
}

beforeAll(async () => {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }))
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }))
  }
})

describe('deleteObject', () => {
  test('removes the object from S3 and its metadata row', async () => {
    const { ctx, storage } = setup()
    const key = `${prefix}single.txt`
    await put(key, 'hello')
    await storage.syncMetadata(ctx, key)
    expect(await storage.getMetadata(ctx, key)).not.toBeNull()

    await storage.deleteObject(ctx, key)

    expect(await existsInS3(key)).toBe(false)
    expect(await storage.getMetadata(ctx, key)).toBeNull()
  })

  test('does not fail for a key that does not exist', async () => {
    const { ctx, storage } = setup()
    await expect(storage.deleteObject(ctx, `${prefix}missing.txt`)).resolves.toBeUndefined()
  })
})

describe('deleteObjects', () => {
  test('deletes many objects, including a key that does not exist', async () => {
    const { ctx, storage } = setup()
    const keys = [`${prefix}bulk/a.txt`, `${prefix}bulk/b.txt`, `${prefix}bulk/c.txt`]
    for (const key of keys) {
      await put(key, key)
      await storage.syncMetadata(ctx, key)
    }
    const missing = `${prefix}bulk/missing.txt`

    const result = await storage.deleteObjects(ctx, [...keys, missing, keys[0]])

    expect(result.failed).toEqual([])
    expect(result.deleted.sort()).toEqual([...keys, missing].sort())
    for (const key of keys) {
      expect(await existsInS3(key)).toBe(false)
      expect(await storage.getMetadata(ctx, key)).toBeNull()
    }
  })

  test('keeps metadata and reports keys when the request fails', async () => {
    const { ctx, storage } = setup()
    const key = `${prefix}bulk/kept.txt`
    await put(key, 'kept')
    await storage.syncMetadata(ctx, key)
    const broken = new S3Storage(api as unknown as ComponentApi, {
      bucket: 'convex-s3-test-does-not-exist',
      region: 'us-east-1',
      ...credentials,
      endpoint,
      publicBaseUrl: endpoint,
    })

    const result = await broken.deleteObjects(ctx, [key])

    expect(result.deleted).toEqual([])
    expect(result.failed.map((f) => f.key)).toEqual([key])
    expect(await storage.getMetadata(ctx, key)).not.toBeNull()
    expect(await existsInS3(key)).toBe(true)
    await storage.deleteObject(ctx, key)
  })

  test('returns empty lists for no keys', async () => {
    const { ctx, storage } = setup()
    expect(await storage.deleteObjects(ctx, [])).toEqual({ deleted: [], failed: [] })
  })
})

describe('syncMetadata', () => {
  test('reads size and content type from S3, not from the caller', async () => {
    const { ctx, storage } = setup()
    const key = `${prefix}sync.json`
    const body = JSON.stringify({ hello: 'world' })
    await put(key, body, 'application/json')

    const record = await storage.syncMetadata(ctx, key, {
      contentType: 'image/png',
      size: 999999,
    })

    expect(record).toMatchObject({ key, bucket, contentType: 'application/json', size: body.length })
    expect(await storage.getMetadata(ctx, key)).toEqual({
      key,
      bucket,
      contentType: 'application/json',
      size: body.length,
    })
    await storage.deleteObject(ctx, key)
  })

  test('throws a clear error when the object does not exist', async () => {
    const { ctx, storage } = setup()
    const key = `${prefix}never-uploaded.txt`
    await expect(storage.syncMetadata(ctx, key)).rejects.toThrow(/does not exist/)
    expect(await storage.getMetadata(ctx, key)).toBeNull()
  })
})
