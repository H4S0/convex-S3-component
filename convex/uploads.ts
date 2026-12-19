import { mutation, query } from './_generated/server'
import { v } from 'convex/values'
import schema from './schema'

// Tracks multipart uploads that are in progress, so ones that were never
// completed (closed tab, lost connection) can be found and aborted later.
// S3 keeps the parts of an unfinished upload, and bills for them, until the
// upload is completed or aborted.

const uploadFields = schema.tables.uploads.validator.fields

export const startUpload = mutation({
  args: {
    bucket: v.string(),
    key: v.string(),
    uploadId: v.string(),
    contentType: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert('uploads', { ...args, createdAt: Date.now() })
    return null
  },
})

/** Removes an upload's record once it is completed or aborted. */
export const finishUpload = mutation({
  args: { bucket: v.string(), uploadId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('uploads')
      .withIndex('bucket_uploadId', (q) =>
        q.eq('bucket', args.bucket).eq('uploadId', args.uploadId),
      )
      .unique()
    if (existing) await ctx.db.delete(existing._id)
    return null
  },
})

export const getUpload = query({
  args: { bucket: v.string(), uploadId: v.string() },
  returns: v.union(v.object(uploadFields), v.null()),
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query('uploads')
      .withIndex('bucket_uploadId', (q) =>
        q.eq('bucket', args.bucket).eq('uploadId', args.uploadId),
      )
      .unique()
    if (!doc) return null
    const { _id, _creationTime, ...rest } = doc
    return rest
  },
})

/** Uploads in `bucket` started before `startedBefore` (ms since epoch), oldest first. */
export const listStaleUploads = query({
  args: {
    bucket: v.string(),
    startedBefore: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.array(v.object(uploadFields)),
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query('uploads')
      .withIndex('bucket_createdAt', (q) =>
        q.eq('bucket', args.bucket).lt('createdAt', args.startedBefore),
      )
      .take(args.limit ?? 100)
    return docs.map(({ _id, _creationTime, ...rest }) => rest)
  },
})
