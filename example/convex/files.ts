import { v } from 'convex/values'
import { action, query } from './_generated/server'
import { getStorage, usingLocalS3 } from './storage'

// NOTE: these functions have no auth checks. That's fine for a local demo;
// a real app must decide who may upload, list and read files.

/** Which S3 the demo is talking to, for the banner in the UI. */
export const info = query({
  args: {},
  handler: async () => {
    const local = usingLocalS3()
    return {
      local,
      bucket: local ? 'convex-s3-demo' : process.env.S3_BUCKET!,
      endpoint: local
        ? 'http://localhost:9000'
        : (process.env.S3_ENDPOINT ?? `AWS S3 (${process.env.S3_REGION})`),
    }
  },
})

export const generateUploadUrl = action({
  args: { fileName: v.string(), contentType: v.string() },
  handler: async (_ctx, { fileName, contentType }) => {
    const safeName = fileName.replace(/[^\w.-]+/g, '_').slice(-100)
    return getStorage().generateUploadUrl({
      key: `uploads/${Date.now()}-${safeName}`,
      contentType,
    })
  },
})

/**
 * Presigned POST with limits that S3 enforces: at most 1 MB, images only.
 * A disallowed type throws here, before anything is signed; a file that is too
 * big is refused by S3 itself.
 */
export const generateUploadPost = action({
  args: { fileName: v.string(), contentType: v.string() },
  handler: async (_ctx, { fileName, contentType }) => {
    const safeName = fileName.replace(/[^\w.-]+/g, '_').slice(-100)
    return getStorage().generateUploadPost({
      key: `uploads/${Date.now()}-${safeName}`,
      contentType,
      maxSize: 1024 * 1024,
      allowedContentTypes: ['image/*'],
    })
  },
})

/**
 * Called by the browser after its PUT to S3 succeeds. Size and content type
 * are read from S3, so the browser only sends the key.
 */
export const saveFile = action({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    await getStorage().syncMetadata(ctx, key)
  },
})

export const listFiles = query({
  args: {},
  handler: async (ctx) => {
    const storage = getStorage()
    const files = await storage.listMetadata(ctx, { limit: 200 })
    return files
      .map((file) => ({ ...file, publicUrl: storage.getPublicUrl(file.key) }))
      .reverse()
  },
})

/** Deletes the object from S3 and its metadata row. */
export const deleteFile = action({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    await getStorage().deleteObject(ctx, key)
  },
})

export const getDownloadUrl = action({
  args: { key: v.string(), download: v.optional(v.boolean()) },
  handler: async (_ctx, { key, download }) => {
    const fileName = key.split('/').pop() ?? 'file'
    return getStorage().getSignedUrl(key, {
      expiresIn: 300,
      responseContentDisposition: download
        ? `attachment; filename="${fileName}"`
        : undefined,
    })
  },
})

// --- Multipart uploads for large files ---------------------------------
// The browser splits the file into parts and uploads them straight to S3
// (see uploadMultipart in src/browser.ts); these actions start, sign, finish
// and cancel the upload.

export const createMultipartUpload = action({
  args: { fileName: v.string(), contentType: v.string() },
  handler: async (ctx, { fileName, contentType }) => {
    const safeName = fileName.replace(/[^\w.-]+/g, '_').slice(-100)
    return getStorage().createMultipartUpload(ctx, {
      key: `uploads/${Date.now()}-${safeName}`,
      contentType,
    })
  },
})

export const getMultipartPartUrls = action({
  args: { key: v.string(), uploadId: v.string(), partNumbers: v.array(v.number()) },
  handler: async (_ctx, args) => getStorage().getMultipartPartUrls(args),
})

export const completeMultipartUpload = action({
  args: {
    key: v.string(),
    uploadId: v.string(),
    parts: v.array(v.object({ partNumber: v.number(), etag: v.string() })),
  },
  handler: async (ctx, args) => getStorage().completeMultipartUpload(ctx, args),
})

export const abortMultipartUpload = action({
  args: { key: v.string(), uploadId: v.string() },
  handler: async (ctx, args) => getStorage().abortMultipartUpload(ctx, args),
})
