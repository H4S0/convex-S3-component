import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export default defineSchema({
  metadata: defineTable({
    key: v.string(),
    bucket: v.string(),
    contentType: v.optional(v.string()),
    size: v.optional(v.number()),
  })
    .index('bucket', ['bucket'])
    .index('bucket_key', ['bucket', 'key']),
  // Multipart uploads that were started but not yet completed or aborted.
  uploads: defineTable({
    bucket: v.string(),
    key: v.string(),
    uploadId: v.string(),
    contentType: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('bucket_uploadId', ['bucket', 'uploadId'])
    .index('bucket_createdAt', ['bucket', 'createdAt']),
})
