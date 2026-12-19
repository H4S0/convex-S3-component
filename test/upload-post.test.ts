// Integration tests for S3Storage.generateUploadPost against a real
// S3-compatible server (RustFS locally: `pnpm s3`). They check that S3 itself
// enforces the POST policy, not just that we sign the right conditions.

import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { S3Storage, type UploadPost } from '../src/client'
import type { ComponentApi } from '../convex/_generated/component'
import {
  S3_TEST_BUCKET,
  deletePrefix,
  ensureTestBucket,
  s3,
  testS3Config,
  uniquePrefix,
} from './helpers/s3'

// generateUploadPost never touches the component, so a stub is enough.
const storage = new S3Storage({} as ComponentApi, testS3Config)
const prefix = uniquePrefix()

/** Sends the form like a browser would: signed fields first, file last. */
async function postForm(
  post: Pick<UploadPost, 'url' | 'fields'>,
  body: Uint8Array | string,
  overrides: Record<string, string> = {},
) {
  const form = new FormData()
  for (const [name, value] of Object.entries({ ...post.fields, ...overrides })) {
    form.append(name, value)
  }
  form.append('file', new Blob([body as BlobPart]), 'upload.bin')
  const res = await fetch(post.url, { method: 'POST', body: form })
  return { status: res.status, body: await res.text() }
}

/**
 * A broken policy condition is refused: AWS answers 403 AccessDenied, RustFS
 * 400 InvalidPolicyDocument. Either is fine, as long as nothing is stored.
 */
function expectPolicyRejection(res: { status: number; body: string }) {
  expect([400, 403], res.body).toContain(res.status)
  expect(res.body).toMatch(/AccessDenied|InvalidPolicyDocument/)
}

async function objectExists(key: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: S3_TEST_BUCKET, Key: key }))
    return true
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode
    if (status === 404) return false
    throw err
  }
}

beforeAll(async () => {
  await ensureTestBucket()
})

afterAll(async () => {
  await deletePrefix(prefix)
})

describe('generateUploadPost: accepted uploads', () => {
  it('uploads a small allowed file that can be read back', async () => {
    const key = `${prefix}ok.png`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'image/png',
      maxSize: 1024,
      allowedContentTypes: ['image/*'],
      cacheControl: 'public, max-age=60',
    })
    expect(post.key).toBe(key)
    expect(post.publicUrl).toBe(`${testS3Config.publicBaseUrl}/${key}`)
    expect(post.fields).toMatchObject({
      key,
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=60',
    })

    const res = await postForm(post, 'fake png bytes')
    expect(res.status, res.body).toBeGreaterThanOrEqual(200)
    expect(res.status, res.body).toBeLessThan(300)

    const obj = await s3.send(
      new GetObjectCommand({ Bucket: S3_TEST_BUCKET, Key: key }),
    )
    expect(await obj.Body!.transformToString()).toBe('fake png bytes')
    expect(obj.ContentType).toBe('image/png')
    expect(obj.CacheControl).toBe('public, max-age=60')
  })

  it('accepts a file of exactly maxSize bytes', async () => {
    const key = `${prefix}exact.bin`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'application/octet-stream',
      maxSize: 100,
    })
    const res = await postForm(post, new Uint8Array(100))
    expect(res.status, res.body).toBeLessThan(300)
    expect(await objectExists(key)).toBe(true)
  })

  it('uses a random UUID key when none is given', async () => {
    const post = await storage.generateUploadPost({
      contentType: 'text/plain',
      maxSize: 10,
    })
    expect(post.key).toMatch(/^[0-9a-f-]{36}$/)
    expect(post.fields.key).toBe(post.key)
  })
})

describe('generateUploadPost: limits enforced by S3', () => {
  it('rejects a file larger than maxSize', async () => {
    const key = `${prefix}too-big.bin`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'application/octet-stream',
      maxSize: 100,
    })
    const res = await postForm(post, new Uint8Array(101))
    expect(res.status).toBe(400)
    expect(res.body).toContain('EntityTooLarge')
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects an empty file (minSize defaults to 1)', async () => {
    const key = `${prefix}empty.bin`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'application/octet-stream',
      maxSize: 100,
    })
    const res = await postForm(post, new Uint8Array(0))
    expect(res.status).toBe(400)
    expect(res.body).toContain('EntityTooSmall')
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects a file smaller than minSize', async () => {
    const key = `${prefix}too-small.bin`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'application/octet-stream',
      minSize: 10,
      maxSize: 100,
    })
    const res = await postForm(post, new Uint8Array(9))
    expect(res.status).toBe(400)
    expect(res.body).toContain('EntityTooSmall')
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects a form whose Content-Type was changed after signing', async () => {
    const key = `${prefix}tampered-type.png`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'image/png',
      maxSize: 1024,
      allowedContentTypes: ['image/*'],
    })
    const res = await postForm(post, '<html>', { 'Content-Type': 'text/html' })
    expectPolicyRejection(res)
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects a form whose key was changed after signing', async () => {
    const key = `${prefix}signed-key.txt`
    const otherKey = `${prefix}other-key.txt`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'text/plain',
      maxSize: 1024,
    })
    const res = await postForm(post, 'hi', { key: otherKey })
    expectPolicyRejection(res)
    expect(await objectExists(otherKey)).toBe(false)
  })

  it('rejects a form with an extra field the policy does not cover', async () => {
    const key = `${prefix}extra-field.txt`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'text/plain',
      maxSize: 1024,
    })
    const res = await postForm(post, 'hi', {
      'Content-Disposition': 'attachment; filename="evil.exe"',
    })
    expectPolicyRejection(res)
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects a form after the policy expired', async () => {
    const key = `${prefix}expired.txt`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'text/plain',
      maxSize: 1024,
      expiresIn: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const res = await postForm(post, 'hi')
    expect(res.status).toBe(403)
    expect(await objectExists(key)).toBe(false)
  })

  it('rejects a form with a forged signature', async () => {
    const key = `${prefix}forged.txt`
    const post = await storage.generateUploadPost({
      key,
      contentType: 'text/plain',
      maxSize: 1024,
    })
    const res = await postForm(post, 'hi', {
      'X-Amz-Signature': '0'.repeat(64),
    })
    expect(res.status).toBe(403)
    expect(await objectExists(key)).toBe(false)
  })
})

describe('generateUploadPost: checks before signing', () => {
  it('throws when the content type is not allowed', async () => {
    await expect(
      storage.generateUploadPost({
        contentType: 'text/html',
        maxSize: 1024,
        allowedContentTypes: ['image/*', 'application/pdf'],
      }),
    ).rejects.toThrow(
      'Content type "text/html" is not allowed. Allowed: image/*, application/pdf.',
    )
  })

  it('matches exact types, wildcards and parameters case-insensitively', async () => {
    const allowed = ['image/*', 'Text/Plain']
    for (const contentType of [
      'image/png',
      'IMAGE/JPEG',
      'text/plain; charset=utf-8',
    ]) {
      await expect(
        storage.generateUploadPost({
          contentType,
          maxSize: 10,
          allowedContentTypes: allowed,
        }),
      ).resolves.toBeDefined()
    }
    for (const contentType of ['imagex/png', 'text/plainx', 'application/json']) {
      await expect(
        storage.generateUploadPost({
          contentType,
          maxSize: 10,
          allowedContentTypes: allowed,
        }),
      ).rejects.toThrow('is not allowed')
    }
  })

  it('validates maxSize and minSize', async () => {
    await expect(
      storage.generateUploadPost({ contentType: 'text/plain', maxSize: 0 }),
    ).rejects.toThrow('maxSize')
    await expect(
      storage.generateUploadPost({ contentType: 'text/plain', maxSize: 1.5 }),
    ).rejects.toThrow('maxSize')
    await expect(
      storage.generateUploadPost({
        contentType: 'text/plain',
        maxSize: 10,
        minSize: 11,
      }),
    ).rejects.toThrow('minSize')
  })

  it('requires a content type', async () => {
    await expect(
      storage.generateUploadPost({ contentType: '', maxSize: 10 }),
    ).rejects.toThrow('contentType is required')
  })
})
