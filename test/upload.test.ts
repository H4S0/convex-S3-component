/// <reference types="vite/client" />
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { convexTest } from 'convex-test'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { api } from '../convex/_generated/api'
import type { ComponentApi } from '../convex/_generated/component'
import schema from '../convex/schema'
import { S3Storage } from '../src/client'
import {
  deletePrefix,
  ensureTestBucket,
  s3,
  S3_TEST_BUCKET,
  testS3Config,
  uniquePrefix,
} from './helpers/s3'

const modules = import.meta.glob('../convex/**/*.ts')

/** The component's own functions, run in convex-test as if mounted in an app. */
function setupComponent() {
  const t = convexTest(schema, modules)
  // S3Storage only needs runQuery/runMutation/runAction; forward them to
  // convex-test so the client's ctx-based methods run against the real
  // component functions.
  const ctx = {
    runQuery: (ref: any, args?: any) => t.query(ref, args),
    runMutation: (ref: any, args?: any) => t.mutation(ref, args),
    runAction: (ref: any, args?: any) => t.action(ref, args),
  } as any
  return { t, ctx }
}

// `api` from the component's own _generated has the same function paths
// (lib:getMetadata, ...) that ComponentApi references in a host app.
const component = api as unknown as ComponentApi

describe('uploads against real S3', () => {
  const prefix = uniquePrefix()
  const storage = new S3Storage(component, testS3Config)

  beforeAll(async () => {
    await ensureTestBucket()
  })

  afterAll(async () => {
    await deletePrefix(prefix)
  })

  test('presigned PUT, then presigned GET returns the same bytes and type', async () => {
    const body = `hello from ${prefix} ${'x'.repeat(1000)}`
    const { key, url, publicUrl } = await storage.generateUploadUrl({
      key: `${prefix}hello.txt`,
      contentType: 'text/plain',
    })
    expect(key).toBe(`${prefix}hello.txt`)
    expect(publicUrl).toBe(`${testS3Config.publicBaseUrl}/${prefix}hello.txt`)
    // No checksum is signed into the URL, so plain browser PUTs work.
    expect(url).not.toMatch(/x-amz-checksum|x-amz-sdk-checksum/i)

    const put = await fetch(url, {
      method: 'PUT',
      body,
      headers: { 'Content-Type': 'text/plain' },
    })
    expect(put.status, await put.clone().text()).toBe(200)

    const get = await fetch(await storage.getSignedUrl(key))
    expect(get.status).toBe(200)
    expect(get.headers.get('content-type')).toBe('text/plain')
    expect(await get.text()).toBe(body)
  })

  test('binary uploads round-trip unchanged', async () => {
    const bytes = new Uint8Array(256 * 1024)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 256
    const { key, url } = await storage.generateUploadUrl({
      key: `${prefix}blob.bin`,
      contentType: 'application/octet-stream',
    })
    const put = await fetch(url, {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    expect(put.status).toBe(200)

    const get = await fetch(await storage.getSignedUrl(key, 60))
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes)
  })

  test('without a key, a random UUID key is generated', async () => {
    const a = await storage.generateUploadUrl()
    const b = await storage.generateUploadUrl()
    expect(a.key).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.key).not.toBe(b.key)
  })

  test('cacheControl and contentDisposition reach the stored object', async () => {
    const cacheControl = 'public, max-age=31536000, immutable'
    const contentDisposition = 'attachment; filename="report.pdf"'
    const { key, url } = await storage.generateUploadUrl({
      key: `${prefix}report.pdf`,
      contentType: 'application/pdf',
      cacheControl,
      contentDisposition,
    })
    // These are signed headers, so the client must send the same values.
    const put = await fetch(url, {
      method: 'PUT',
      body: '%PDF-1.4 fake',
      headers: {
        'Content-Type': 'application/pdf',
        'Cache-Control': cacheControl,
        'Content-Disposition': contentDisposition,
      },
    })
    expect(put.status).toBe(200)

    const head = await s3.send(
      new HeadObjectCommand({ Bucket: S3_TEST_BUCKET, Key: key }),
    )
    expect(head.ContentType).toBe('application/pdf')
    expect(head.CacheControl).toBe(cacheControl)
    expect(head.ContentDisposition).toBe(contentDisposition)
  })

  test('defaultCacheControl applies when no cacheControl is given', async () => {
    const withDefault = new S3Storage(component, {
      ...testS3Config,
      defaultCacheControl: 'public, max-age=60',
    })
    const { key, url } = await withDefault.generateUploadUrl(
      `${prefix}default-cache.txt`,
    )
    const put = await fetch(url, {
      method: 'PUT',
      body: 'cached',
      headers: { 'Cache-Control': 'public, max-age=60' },
    })
    expect(put.status).toBe(200)

    const head = await s3.send(
      new HeadObjectCommand({ Bucket: S3_TEST_BUCKET, Key: key }),
    )
    expect(head.CacheControl).toBe('public, max-age=60')
  })

  test('getSignedUrl response overrides change the download headers', async () => {
    const { key, url } = await storage.generateUploadUrl({
      key: `${prefix}override.txt`,
      contentType: 'text/plain',
    })
    await fetch(url, {
      method: 'PUT',
      body: 'override me',
      headers: { 'Content-Type': 'text/plain' },
    })

    const signed = await storage.getSignedUrl(key, {
      expiresIn: 60,
      responseContentDisposition: 'attachment; filename="x.txt"',
      responseContentType: 'application/x-test',
      responseCacheControl: 'no-store',
    })
    const get = await fetch(signed)
    expect(get.status).toBe(200)
    expect(get.headers.get('content-disposition')).toBe(
      'attachment; filename="x.txt"',
    )
    expect(get.headers.get('content-type')).toBe('application/x-test')
    expect(get.headers.get('cache-control')).toBe('no-store')
  })

  test('keys with spaces and slashes upload and download', async () => {
    // No '?', ':', '*' etc.: RustFS on a Windows host refuses them in keys.
    const key = `${prefix}my folder/sub dir/a b+c&d#é.txt`
    const { url, publicUrl } = await storage.generateUploadUrl({
      key,
      contentType: 'text/plain',
    })
    expect(publicUrl).toBe(
      `${testS3Config.publicBaseUrl}/${prefix}my%20folder/sub%20dir/a%20b%2Bc%26d%23%C3%A9.txt`,
    )
    const put = await fetch(url, {
      method: 'PUT',
      body: 'odd key',
      headers: { 'Content-Type': 'text/plain' },
    })
    expect(put.status).toBe(200)

    const get = await fetch(await storage.getSignedUrl(key))
    expect(await get.text()).toBe('odd key')
  })
})

describe('getPublicUrl', () => {
  const base = {
    bucket: 'my-bucket',
    accessKeyId: 'AKIA',
    secretAccessKey: 'secret',
  }

  test('encodes each path segment but keeps the slashes', () => {
    const storage = new S3Storage(component, {
      ...base,
      region: 'eu-west-1',
      publicBaseUrl: 'https://cdn.example.com',
    })
    expect(storage.getPublicUrl('a b/c d/ü.png')).toBe(
      'https://cdn.example.com/a%20b/c%20d/%C3%BC.png',
    )
    expect(storage.getPublicUrl('100%/#hash?q=1')).toBe(
      'https://cdn.example.com/100%25/%23hash%3Fq%3D1',
    )
  })

  test('strips trailing slashes from publicBaseUrl', () => {
    const storage = new S3Storage(component, {
      ...base,
      region: 'eu-west-1',
      publicBaseUrl: 'https://cdn.example.com/assets//',
    })
    expect(storage.getPublicUrl('logo.png')).toBe(
      'https://cdn.example.com/assets/logo.png',
    )
  })

  test('falls back to the AWS virtual-hosted URL', () => {
    const east = new S3Storage(component, { ...base, region: 'us-east-1' })
    expect(east.getPublicUrl('x y.png')).toBe(
      'https://my-bucket.s3.amazonaws.com/x%20y.png',
    )
    const west = new S3Storage(component, { ...base, region: 'eu-west-1' })
    expect(west.getPublicUrl('x.png')).toBe(
      'https://my-bucket.s3.eu-west-1.amazonaws.com/x.png',
    )
  })

  test('a custom endpoint requires publicBaseUrl', () => {
    expect(
      () =>
        new S3Storage(component, {
          ...base,
          region: 'auto',
          endpoint: 'https://example.r2.cloudflarestorage.com',
        }),
    ).toThrow(/S3_PUBLIC_BASE_URL/)
  })

  test('missing settings are reported by env var name', () => {
    expect(
      () => new S3Storage(component, { bucket: 'b', region: 'r' }),
    ).toThrow(/S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/)
  })
})

describe('component metadata functions', () => {
  test('upsertMetadata inserts, then patches the same bucket+key', async () => {
    const { t } = setupComponent()
    const first = await t.mutation(api.lib.upsertMetadata, {
      bucket: 'b1',
      key: 'a.txt',
      contentType: 'text/plain',
      size: 3,
    })
    expect(first).toEqual({ isNew: true })

    const second = await t.mutation(api.lib.upsertMetadata, {
      bucket: 'b1',
      key: 'a.txt',
      contentType: 'text/markdown',
      size: 10,
    })
    expect(second).toEqual({ isNew: false })

    expect(
      await t.query(api.lib.getMetadata, { bucket: 'b1', key: 'a.txt' }),
    ).toEqual({
      bucket: 'b1',
      key: 'a.txt',
      contentType: 'text/markdown',
      size: 10,
    })
    expect(await t.query(api.lib.listMetadata, { bucket: 'b1' })).toHaveLength(
      1,
    )
  })

  test('getMetadata returns null for unknown keys and other buckets', async () => {
    const { t } = setupComponent()
    await t.mutation(api.lib.upsertMetadata, { bucket: 'b1', key: 'a.txt' })
    expect(
      await t.query(api.lib.getMetadata, { bucket: 'b1', key: 'nope' }),
    ).toBeNull()
    expect(
      await t.query(api.lib.getMetadata, { bucket: 'b2', key: 'a.txt' }),
    ).toBeNull()
  })

  test('listMetadata is scoped to the bucket and honours limit', async () => {
    const { t } = setupComponent()
    for (let i = 0; i < 5; i++) {
      await t.mutation(api.lib.upsertMetadata, { bucket: 'b1', key: `f${i}` })
    }
    await t.mutation(api.lib.upsertMetadata, { bucket: 'b2', key: 'other' })

    const all = await t.query(api.lib.listMetadata, { bucket: 'b1' })
    expect(all.map((f) => f.key)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4'])
    // System fields are stripped.
    expect(all[0]).not.toHaveProperty('_id')
    expect(all[0]).not.toHaveProperty('_creationTime')

    expect(
      await t.query(api.lib.listMetadata, { bucket: 'b1', limit: 2 }),
    ).toHaveLength(2)
    expect(await t.query(api.lib.listMetadata, { bucket: 'b2' })).toEqual([
      { bucket: 'b2', key: 'other' },
    ])
  })

  test('deleteMetadata removes the row and is a no-op when missing', async () => {
    const { t } = setupComponent()
    await t.mutation(api.lib.upsertMetadata, { bucket: 'b1', key: 'a.txt' })
    await t.mutation(api.lib.upsertMetadata, { bucket: 'b2', key: 'a.txt' })

    expect(
      await t.mutation(api.lib.deleteMetadata, { bucket: 'b1', key: 'a.txt' }),
    ).toBeNull()
    expect(
      await t.query(api.lib.getMetadata, { bucket: 'b1', key: 'a.txt' }),
    ).toBeNull()
    // Same key in another bucket is untouched.
    expect(
      await t.query(api.lib.getMetadata, { bucket: 'b2', key: 'a.txt' }),
    ).not.toBeNull()

    await t.mutation(api.lib.deleteMetadata, { bucket: 'b1', key: 'a.txt' })
  })
})

describe('S3Storage metadata methods (through convex-test)', () => {
  const storage = new S3Storage(component, testS3Config)
  const prefix = uniquePrefix()

  // syncMetadata reads size and type from S3, so the objects must exist.
  async function putObject(key: string, size: number, contentType: string) {
    await s3.send(
      new PutObjectCommand({
        Bucket: S3_TEST_BUCKET,
        Key: key,
        Body: new Uint8Array(size),
        ContentType: contentType,
      }),
    )
  }

  beforeAll(async () => {
    await ensureTestBucket()
  })

  afterAll(async () => {
    await deletePrefix(prefix)
  })

  test('syncMetadata, getMetadata, listMetadata use the configured bucket', async () => {
    const { t, ctx } = setupComponent()
    const cat = `${prefix}photos/cat.png`
    const dog = `${prefix}photos/dog.png`
    await putObject(cat, 1234, 'image/png')
    await putObject(dog, 99, 'image/png')
    await storage.syncMetadata(ctx, cat)
    await storage.syncMetadata(ctx, dog)

    expect(await storage.getMetadata(ctx, cat)).toEqual({
      bucket: S3_TEST_BUCKET,
      key: cat,
      contentType: 'image/png',
      size: 1234,
    })
    expect(await storage.listMetadata(ctx, { limit: 1 })).toHaveLength(1)
    expect(await storage.listMetadata(ctx)).toHaveLength(2)

    // Another bucket's S3Storage doesn't see these rows.
    const other = new S3Storage(component, {
      ...testS3Config,
      bucket: 'another-bucket',
    })
    expect(await other.listMetadata(ctx)).toEqual([])

    // The rows really are in the component's table.
    const rows = await t.run((c) => c.db.query('metadata').collect())
    expect(rows).toHaveLength(2)
  })

  test('deleteObject removes the metadata row', async () => {
    const { ctx } = setupComponent()
    const key = `${prefix}gone.txt`
    await putObject(key, 1, 'text/plain')
    await storage.syncMetadata(ctx, key)
    await storage.deleteObject(ctx, key)
    expect(await storage.getMetadata(ctx, key)).toBeNull()
  })
})
