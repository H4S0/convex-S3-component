import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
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

export interface DownloadUrlOptions {
  expiresIn?: number
  responseCacheControl?: string
  responseContentDisposition?: string
  responseContentType?: string
}

export interface CreateMultipartUploadOptions {
  key?: string
  contentType: string
  cacheControl?: string
  contentDisposition?: string
}

export interface MultipartPartUrlsOptions {
  key: string
  uploadId: string
  /** Part numbers to sign, 1 to 10,000. */
  partNumbers: number[]
  /** Seconds each URL stays valid. Defaults to 3600. */
  expiresIn?: number
}

export interface CompletedPart {
  partNumber: number
  etag: string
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
  runQuery: GenericQueryCtx<GenericDataModel>['runQuery']
  runMutation: GenericMutationCtx<GenericDataModel>['runMutation']
}

type ResolvedS3Config = Required<
  Omit<S3Config, 'publicBaseUrl' | 'defaultCacheControl' | 'endpoint'>
> &
  Pick<S3Config, 'publicBaseUrl' | 'defaultCacheControl' | 'endpoint'>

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

  async syncMetadata(
    ctx: RunActionCtx,
    key: string,
    metadata: { contentType: string; size: number },
  ) {
    await ctx.runMutation(this.component.lib.upsertMetadata, {
      key,
      bucket: this.config.bucket,
      contentType: metadata.contentType,
      size: metadata.size,
    })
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

  async deleteObject(ctx: RunMutationCtx, key: string) {
    await ctx.runMutation(this.component.lib.deleteMetadata, {
      key,
      bucket: this.config.bucket,
    })
  }

  // --- Multipart uploads -------------------------------------------------
  // For large files: the browser uploads the file in parts (at least 5 MiB
  // each, except the last) straight to S3 using presigned UploadPart URLs.
  // Every started upload is recorded in the component's `uploads` table until
  // it is completed or aborted, so abandoned ones can be cleaned up with
  // abortStaleUploads().

  /** Starts a multipart upload. Run it from an action. */
  async createMultipartUpload(
    ctx: RunMutationCtx,
    options: CreateMultipartUploadOptions,
  ): Promise<{ key: string; uploadId: string }> {
    const key = options.key ?? crypto.randomUUID()
    const result = await this.getClient().send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: options.contentType,
        CacheControl: options.cacheControl ?? this.config.defaultCacheControl,
        ContentDisposition: options.contentDisposition,
      }),
    )
    if (!result.UploadId) {
      throw new Error('S3 did not return an UploadId for the multipart upload')
    }
    await ctx.runMutation(this.component.uploads.startUpload, {
      bucket: this.config.bucket,
      key,
      uploadId: result.UploadId,
      contentType: options.contentType,
    })
    return { key, uploadId: result.UploadId }
  }

  /** Presigned PUT URLs for the given parts of a multipart upload. */
  async getMultipartPartUrls(
    options: MultipartPartUrlsOptions,
  ): Promise<Array<{ partNumber: number; url: string }>> {
    const client = this.getClient()
    return Promise.all(
      options.partNumbers.map(async (partNumber) => {
        if (
          !Number.isInteger(partNumber) ||
          partNumber < 1 ||
          partNumber > 10000
        ) {
          throw new Error(
            `Invalid part number ${partNumber}: must be an integer from 1 to 10000`,
          )
        }
        const url = await getSignedUrl(
          client,
          new UploadPartCommand({
            Bucket: this.config.bucket,
            Key: options.key,
            UploadId: options.uploadId,
            PartNumber: partNumber,
          }),
          { expiresIn: options.expiresIn ?? 3600 },
        )
        return { partNumber, url }
      }),
    )
  }

  /**
   * Completes a multipart upload and records the object's metadata (size and
   * content type as S3 reports them). Run it from an action.
   */
  async completeMultipartUpload(
    ctx: RunMutationCtx,
    options: { key: string; uploadId: string; parts: CompletedPart[] },
  ): Promise<{
    key: string
    size: number
    contentType?: string
    publicUrl: string
  }> {
    if (options.parts.length === 0) {
      throw new Error('completeMultipartUpload needs at least one part')
    }
    const client = this.getClient()
    const parts = [...options.parts].sort((a, b) => a.partNumber - b.partNumber)
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: options.key,
        UploadId: options.uploadId,
        MultipartUpload: {
          Parts: parts.map((part) => ({
            PartNumber: part.partNumber,
            ETag: part.etag,
          })),
        },
      }),
    )
    await ctx.runMutation(this.component.uploads.finishUpload, {
      bucket: this.config.bucket,
      uploadId: options.uploadId,
    })
    const head = await client.send(
      new HeadObjectCommand({ Bucket: this.config.bucket, Key: options.key }),
    )
    const size = head.ContentLength ?? 0
    const contentType = head.ContentType
    await ctx.runMutation(this.component.lib.upsertMetadata, {
      key: options.key,
      bucket: this.config.bucket,
      contentType,
      size,
    })
    return {
      key: options.key,
      size,
      contentType,
      publicUrl: this.getPublicUrl(options.key),
    }
  }

  /**
   * Aborts a multipart upload: S3 deletes the parts uploaded so far. Aborting
   * an upload that no longer exists is not an error. Run it from an action.
   */
  async abortMultipartUpload(
    ctx: RunMutationCtx,
    options: { key: string; uploadId: string },
  ): Promise<void> {
    try {
      await this.getClient().send(
        new AbortMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: options.key,
          UploadId: options.uploadId,
        }),
      )
    } catch (err) {
      if ((err as { name?: string })?.name !== 'NoSuchUpload') throw err
    }
    await ctx.runMutation(this.component.uploads.finishUpload, {
      bucket: this.config.bucket,
      uploadId: options.uploadId,
    })
  }

  /** Multipart uploads in this bucket that are still in progress. */
  async listPendingUploads(
    ctx: RunQueryCtx,
    options?: { olderThanMs?: number; limit?: number },
  ) {
    return ctx.runQuery(this.component.uploads.listStaleUploads, {
      bucket: this.config.bucket,
      startedBefore: Date.now() - (options?.olderThanMs ?? 0),
      limit: options?.limit,
    })
  }

  /**
   * Aborts every multipart upload started more than `olderThanMs` ago that
   * was never completed or aborted. Run it from an action, for example on a
   * Convex cron. Returns how many uploads were aborted.
   */
  async abortStaleUploads(
    ctx: RunMutationCtx,
    options: { olderThanMs: number },
  ): Promise<{ aborted: number }> {
    const startedBefore = Date.now() - options.olderThanMs
    let aborted = 0
    for (;;) {
      const batch = await ctx.runQuery(
        this.component.uploads.listStaleUploads,
        { bucket: this.config.bucket, startedBefore, limit: 100 },
      )
      if (batch.length === 0) break
      for (const upload of batch) {
        await this.abortMultipartUpload(ctx, upload)
        aborted++
      }
    }
    return { aborted }
  }
}
