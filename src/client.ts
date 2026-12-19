import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import type {
  GenericActionCtx,
  GenericMutationCtx,
  GenericQueryCtx,
  GenericDataModel,
} from 'convex/server'
import type { ComponentApi } from '../convex/_generated/component'

export interface S3Config {
  bucket?: string
  region?: string
  accessKeyId?: string
  secretAccessKey?: string
  publicBaseUrl?: string
  defaultCacheControl?: string
  endpoint?: string
}

export interface UploadUrlOptions {
  key?: string
  contentType?: string
  cacheControl?: string
  contentDisposition?: string
  expiresIn?: number
}

export interface UploadPostOptions {
  /** Object key. Defaults to a random UUID. */
  key?: string
  /** Content type of the file. Signed as an exact `Content-Type` condition. */
  contentType: string
  /** Largest accepted file, in bytes. S3 rejects anything bigger. */
  maxSize: number
  /** Smallest accepted file, in bytes. Defaults to 1, so empty files are rejected. */
  minSize?: number
  /**
   * Content types the caller may ask for: exact types (`application/pdf`),
   * wildcards (`image/*`) or `*` for any type. Checked before signing.
   */
  allowedContentTypes?: string[]
  /** Falls back to `defaultCacheControl`. */
  cacheControl?: string
  contentDisposition?: string
  /** Seconds the form stays valid. Defaults to 300. */
  expiresIn?: number
}

export interface UploadPost {
  /** URL to POST the form to. */
  url: string
  /** Form fields to send before the `file` field, unchanged. */
  fields: Record<string, string>
  key: string
  publicUrl: string
}

export interface DownloadUrlOptions {
  expiresIn?: number
  responseCacheControl?: string
  responseContentDisposition?: string
  responseContentType?: string
}

export interface DeleteObjectsResult {
  /** Keys S3 reported as deleted. S3 also reports keys that did not exist. */
  deleted: string[]
  /** Keys S3 could not delete. Their metadata rows are kept. */
  failed: { key: string; code?: string; message: string }[]
}

/** S3 accepts at most 1000 keys per DeleteObjects request. */
const DELETE_OBJECTS_BATCH_SIZE = 1000

function isNotFoundError(err: unknown): boolean {
  const e = err as {
    name?: string
    Code?: string
    $metadata?: { httpStatusCode?: number }
  }
  return (
    e?.name === 'NotFound' ||
    e?.name === 'NoSuchKey' ||
    e?.Code === 'NoSuchKey' ||
    e?.$metadata?.httpStatusCode === 404
  )
}

type RunQueryCtx = {
  runQuery: GenericQueryCtx<GenericDataModel>['runQuery']
}
type RunMutationCtx = {
  runQuery: GenericQueryCtx<GenericDataModel>['runQuery']
  runMutation: GenericMutationCtx<GenericDataModel>['runMutation']
}
type RunActionCtx = {
  runAction: GenericActionCtx<GenericDataModel>['runAction']
  runQuery: GenericActionCtx<GenericDataModel>['runQuery']
  runMutation: GenericActionCtx<GenericDataModel>['runMutation']
}

type ResolvedS3Config = Required<
  Omit<S3Config, 'publicBaseUrl' | 'defaultCacheControl' | 'endpoint'>
> &
  Pick<S3Config, 'publicBaseUrl' | 'defaultCacheControl' | 'endpoint'>

/** The media type without parameters, lowercased: `Text/Plain; charset=utf-8` → `text/plain`. */
function mediaType(contentType: string): string {
  return contentType.split(';')[0]!.trim().toLowerCase()
}

function isContentTypeAllowed(contentType: string, allowed: string[]): boolean {
  const type = mediaType(contentType)
  return allowed.some((pattern) => {
    const wanted = mediaType(pattern)
    if (wanted === '*' || wanted === '*/*') return true
    if (wanted.endsWith('/*')) return type.startsWith(wanted.slice(0, -1))
    return type === wanted
  })
}

function validateS3Config(config: ResolvedS3Config): void {
  const missing: string[] = []

  if (!config.bucket) missing.push('S3_BUCKET')
  if (!config.region) missing.push('S3_REGION')
  if (!config.accessKeyId) missing.push('S3_ACCESS_KEY_ID')
  if (!config.secretAccessKey) missing.push('S3_SECRET_ACCESS_KEY')

  if (missing.length > 0) {
    throw new Error(
      `Missing required S3 environment variables:\n` +
        `  ${missing.join(', ')}\n` +
        `Set them in your Convex dashboard: https://dashboard.convex.dev`,
    )
  }

  // Public URL format is provider-specific and can't be derived from the API endpoint.
  if (config.endpoint && !config.publicBaseUrl) {
    throw new Error(
      `S3_PUBLIC_BASE_URL (or the publicBaseUrl option) must be set when using a custom S3_ENDPOINT.\n` +
        `The public access URL for S3-compatible providers (e.g. Cloudflare R2, MinIO) is not ` +
        `guaranteed to match the API endpoint.`,
    )
  }
}

export class S3Storage {
  private config: ResolvedS3Config
  private component: ComponentApi

  constructor(component: ComponentApi, config?: S3Config) {
    this.component = component
    this.config = {
      bucket: config?.bucket ?? process.env.S3_BUCKET ?? '',
      region: config?.region ?? process.env.S3_REGION ?? '',
      accessKeyId: config?.accessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey:
        config?.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '',
      publicBaseUrl: config?.publicBaseUrl ?? process.env.S3_PUBLIC_BASE_URL,
      defaultCacheControl:
        config?.defaultCacheControl ?? process.env.S3_DEFAULT_CACHE_CONTROL,
      endpoint: config?.endpoint ?? process.env.S3_ENDPOINT,
    }
    validateS3Config(this.config)
  }

  private getClient() {
    return new S3Client({
      region: this.config.region,
      endpoint: this.config.endpoint,
      forcePathStyle: true,
      // Recent SDK versions sign a CRC32 checksum into presigned URLs by
      // default. Browsers don't send the matching header, and S3-compatible
      // providers (RustFS, R2, MinIO) may reject it, so only add checksums
      // when an operation requires one.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
    })
  }

  private normalizeUploadOptions(
    keyOrOptions?: string | UploadUrlOptions,
  ): UploadUrlOptions {
    if (typeof keyOrOptions === 'string') {
      return { key: keyOrOptions }
    }
    return keyOrOptions ?? {}
  }

  private encodeObjectKey(key: string): string {
    return key
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
  }

  getPublicUrl(key: string): string {
    const encodedKey = this.encodeObjectKey(key)
    const baseUrl =
      this.config.publicBaseUrl?.replace(/\/+$/, '') ??
      (this.config.region === 'us-east-1'
        ? `https://${this.config.bucket}.s3.amazonaws.com`
        : `https://${this.config.bucket}.s3.${this.config.region}.amazonaws.com`)
    return `${baseUrl}/${encodedKey}`
  }

  async generateUploadUrl(
    key?: string,
  ): Promise<{ key: string; url: string; publicUrl: string }>
  async generateUploadUrl(
    options?: UploadUrlOptions,
  ): Promise<{ key: string; url: string; publicUrl: string }>
  async generateUploadUrl(
    keyOrOptions?: string | UploadUrlOptions,
  ): Promise<{ key: string; url: string; publicUrl: string }> {
    const options = this.normalizeUploadOptions(keyOrOptions)
    const objectKey = options.key ?? crypto.randomUUID()
    const url = await getSignedUrl(
      this.getClient(),
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
        CacheControl: options.cacheControl ?? this.config.defaultCacheControl,
        ContentDisposition: options.contentDisposition,
        ContentType: options.contentType,
      }),
      { expiresIn: options.expiresIn ?? 300 },
    )
    return { key: objectKey, url, publicUrl: this.getPublicUrl(objectKey) }
  }

  /**
   * Presigned POST upload where S3 itself enforces the limits: file size
   * (`content-length-range`) and an exact `Content-Type`. Unlike a presigned
   * PUT URL, the client can't upload a bigger file or switch the type.
   *
   * The browser sends `fields` as `multipart/form-data`, with the file as the
   * last field.
   */
  async generateUploadPost(options: UploadPostOptions): Promise<UploadPost> {
    const { contentType, maxSize, allowedContentTypes } = options
    const minSize = options.minSize ?? 1

    if (!contentType) {
      throw new Error('generateUploadPost: contentType is required.')
    }
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new Error(
        `generateUploadPost: maxSize must be a positive whole number of bytes, got ${maxSize}.`,
      )
    }
    if (!Number.isSafeInteger(minSize) || minSize < 0 || minSize > maxSize) {
      throw new Error(
        `generateUploadPost: minSize must be a whole number of bytes between 0 and maxSize (${maxSize}), got ${minSize}.`,
      )
    }
    // A POST policy holds one condition per field, so we can't sign "any of
    // these types". Check the requested type here, then sign it exactly.
    if (
      allowedContentTypes &&
      !isContentTypeAllowed(contentType, allowedContentTypes)
    ) {
      throw new Error(
        `Content type "${contentType}" is not allowed. Allowed: ${allowedContentTypes.join(', ')}.`,
      )
    }

    const objectKey = options.key ?? crypto.randomUUID()
    const cacheControl = options.cacheControl ?? this.config.defaultCacheControl
    const fields: Record<string, string> = { 'Content-Type': contentType }
    if (cacheControl) fields['Cache-Control'] = cacheControl
    if (options.contentDisposition) {
      fields['Content-Disposition'] = options.contentDisposition
    }

    const { url, fields: signedFields } = await createPresignedPost(
      this.getClient(),
      {
        Bucket: this.config.bucket,
        Key: objectKey,
        Fields: fields,
        Conditions: [['content-length-range', minSize, maxSize]],
        Expires: options.expiresIn ?? 300,
      },
    )
    return {
      url,
      fields: signedFields,
      key: objectKey,
      publicUrl: this.getPublicUrl(objectKey),
    }
  }

  async getSignedUrl(key: string, expiresIn?: number): Promise<string>
  async getSignedUrl(key: string, options?: DownloadUrlOptions): Promise<string>
  async getSignedUrl(
    key: string,
    expiresInOrOptions: number | DownloadUrlOptions = 3600,
  ): Promise<string> {
    const options =
      typeof expiresInOrOptions === 'number'
        ? { expiresIn: expiresInOrOptions }
        : expiresInOrOptions
    return getSignedUrl(
      this.getClient(),
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ResponseCacheControl: options.responseCacheControl,
        ResponseContentDisposition: options.responseContentDisposition,
        ResponseContentType: options.responseContentType,
      }),
      { expiresIn: options.expiresIn ?? 3600 },
    )
  }

  /**
   * Records an uploaded object in the metadata table. Size and content type
   * are read from S3 with a HEAD request, so they can't be faked by the
   * client. `metadata` is only a fallback for values S3 doesn't return.
   * Throws if the object doesn't exist.
   */
  async syncMetadata(
    ctx: RunActionCtx,
    key: string,
    metadata?: { contentType?: string; size?: number },
  ): Promise<{
    key: string
    bucket: string
    contentType?: string
    size?: number
  }> {
    let head
    try {
      head = await this.getClient().send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
      )
    } catch (err) {
      if (isNotFoundError(err)) {
        throw new Error(
          `Cannot sync metadata: object "${key}" does not exist in bucket "${this.config.bucket}". ` +
            `Call syncMetadata only after the upload has finished.`,
        )
      }
      throw err
    }
    const record = {
      key,
      bucket: this.config.bucket,
      contentType: head.ContentType ?? metadata?.contentType,
      size: head.ContentLength ?? metadata?.size,
    }
    await ctx.runMutation(this.component.lib.upsertMetadata, record)
    return record
  }

  async getMetadata(ctx: RunQueryCtx, key: string) {
    return ctx.runQuery(this.component.lib.getMetadata, {
      key,
      bucket: this.config.bucket,
    })
  }

  async listMetadata(ctx: RunQueryCtx, options?: { limit?: number }) {
    return ctx.runQuery(this.component.lib.listMetadata, {
      bucket: this.config.bucket,
      limit: options?.limit,
    })
  }

  /**
   * Deletes the object from S3, then its metadata row. Deleting a key that
   * doesn't exist is not an error.
   */
  async deleteObject(ctx: RunActionCtx, key: string): Promise<void> {
    await this.getClient().send(
      new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }),
    )
    await ctx.runMutation(this.component.lib.deleteMetadata, {
      key,
      bucket: this.config.bucket,
    })
  }

  /**
   * Deletes many objects from S3 (in batches of up to 1000 keys) and then the
   * metadata rows of the ones that were deleted. Keys that don't exist count
   * as deleted, as S3 reports them that way.
   */
  async deleteObjects(
    ctx: RunActionCtx,
    keys: string[],
  ): Promise<DeleteObjectsResult> {
    const unique = [...new Set(keys)]
    const result: DeleteObjectsResult = { deleted: [], failed: [] }
    const client = this.getClient()

    for (let i = 0; i < unique.length; i += DELETE_OBJECTS_BATCH_SIZE) {
      const batch = unique.slice(i, i + DELETE_OBJECTS_BATCH_SIZE)
      let errors: { key: string; code?: string; message: string }[]
      try {
        const response = await client.send(
          new DeleteObjectsCommand({
            Bucket: this.config.bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              // Only report errors; everything else in the batch was deleted.
              Quiet: true,
            },
          }),
        )
        errors = (response.Errors ?? []).map((e) => ({
          key: e.Key ?? '',
          code: e.Code,
          message: e.Message ?? e.Code ?? 'Unknown error',
        }))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        result.failed.push(...batch.map((key) => ({ key, message })))
        continue
      }

      const failedKeys = new Set(errors.map((e) => e.key))
      const deleted = batch.filter((key) => !failedKeys.has(key))
      result.failed.push(...errors)
      result.deleted.push(...deleted)

      if (deleted.length > 0) {
        await ctx.runMutation(this.component.lib.deleteManyMetadata, {
          keys: deleted,
          bucket: this.config.bucket,
        })
      }
    }

    return result
  }
}
