// Framework-free helper for uploading a large file straight from the browser
// to S3 in parts, using presigned UploadPart URLs from your Convex backend.
// It has no dependencies, so it is safe to import in any frontend bundle:
//
//   import { uploadMultipart } from '@hasoo/convex-s3/browser'
//
// The bucket's CORS configuration must expose the ETag header
// (`"ExposeHeaders": ["ETag"]`), otherwise the browser can't read it and the
// upload can't be completed.

/** S3 rejects parts smaller than 5 MiB (except the last one). */
export const MIN_PART_SIZE = 5 * 1024 * 1024
/** S3 allows at most 10,000 parts per upload. */
export const MAX_PARTS = 10_000
/** Default part size: 8 MiB. */
export const DEFAULT_PART_SIZE = 8 * 1024 * 1024

export interface MultipartProgress {
  /** Bytes sent so far, across all parts. */
  uploadedBytes: number
  totalBytes: number
  /** From 0 to 1. */
  fraction: number
  completedParts: number
  totalParts: number
}

export interface UploadedPart {
  partNumber: number
  etag: string
}

export interface MultipartUploadOptions<TResult> {
  /** Starts the upload on your backend (calls `storage.createMultipartUpload`). */
  create: () => Promise<{ key: string; uploadId: string }>
  /** Returns presigned URLs for the parts (calls `storage.getMultipartPartUrls`). */
  getPartUrls: (args: {
    key: string
    uploadId: string
    partNumbers: number[]
  }) => Promise<Array<{ partNumber: number; url: string }>>
  /** Finishes the upload (calls `storage.completeMultipartUpload`). */
  complete: (args: {
    key: string
    uploadId: string
    parts: UploadedPart[]
  }) => Promise<TResult>
  /** Cancels the upload after a failure (calls `storage.abortMultipartUpload`). */
  abort: (args: { key: string; uploadId: string }) => Promise<unknown>
  /** Bytes per part. At least 5 MiB; raised automatically if the file would need more than 10,000 parts. Default 8 MiB. */
  partSize?: number
  /** Parts uploaded at the same time. Default 4. */
  concurrency?: number
  /** Extra attempts per part after a failure. Default 3. */
  retries?: number
  /** How many part URLs to request per call to `getPartUrls`. Default 20. */
  urlBatchSize?: number
  onProgress?: (progress: MultipartProgress) => void
  /** Cancels the upload. The upload is aborted on S3 and the promise rejects. */
  signal?: AbortSignal
}

/** Splits a file of `size` bytes into part sizes S3 accepts. */
export function planParts(
  size: number,
  partSize = DEFAULT_PART_SIZE,
): Array<{ partNumber: number; start: number; end: number }> {
  if (partSize < MIN_PART_SIZE) {
    throw new Error(
      `partSize must be at least ${MIN_PART_SIZE} bytes (5 MiB), got ${partSize}`,
    )
  }
  const effective = Math.max(partSize, Math.ceil(size / MAX_PARTS))
  const count = Math.max(1, Math.ceil(size / effective))
  const parts = []
  for (let i = 0; i < count; i++) {
    parts.push({
      partNumber: i + 1,
      start: i * effective,
      end: Math.min(size, (i + 1) * effective),
    })
  }
  return parts
}

/**
 * Uploads `file` to S3 in parts and returns what `complete` returns. If a part
 * still fails after its retries, or `signal` is aborted, the upload is
 * aborted on S3 and the promise rejects.
 */
export async function uploadMultipart<TResult>(
  file: Blob,
  options: MultipartUploadOptions<TResult>,
): Promise<TResult> {
  const concurrency = Math.max(1, options.concurrency ?? 4)
  const retries = Math.max(0, options.retries ?? 3)
  const urlBatchSize = Math.max(1, options.urlBatchSize ?? 20)
  const parts = planParts(file.size, options.partSize)
  options.signal?.throwIfAborted()

  const { key, uploadId } = await options.create()

  // Stops the other workers (and in-flight requests) once anything fails.
  const stop = new AbortController()
  const onOuterAbort = () => stop.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onOuterAbort)

  const loaded = new Map<number, number>()
  const etags = new Map<number, string>()
  const report = () => {
    if (!options.onProgress) return
    let uploadedBytes = 0
    for (const bytes of loaded.values()) uploadedBytes += bytes
    options.onProgress({
      uploadedBytes,
      totalBytes: file.size,
      fraction: file.size === 0 ? etags.size / parts.length : uploadedBytes / file.size,
      completedParts: etags.size,
      totalParts: parts.length,
    })
  }

  // Part URLs are fetched lazily in batches, so a large file doesn't need
  // thousands of URLs up front (they would expire before they are used).
  const urls = new Map<number, Promise<string>>()
  const urlFor = (partNumber: number): Promise<string> => {
    let url = urls.get(partNumber)
    if (!url) {
      const batch = parts
        .map((p) => p.partNumber)
        .filter((n) => n >= partNumber && !urls.has(n) && !etags.has(n))
        .slice(0, urlBatchSize)
      const request = options.getPartUrls({ key, uploadId, partNumbers: batch })
      for (const n of batch) {
        const promise = request.then((list) => {
          const found = list.find((entry) => entry.partNumber === n)
          if (!found) throw new Error(`No URL returned for part ${n}`)
          return found.url
        })
        // Avoid unhandled rejections for URLs no worker asked for yet.
        promise.catch(() => {})
        urls.set(n, promise)
      }
      url = urls.get(partNumber)!
    }
    return url
  }

  const uploadPart = async (part: (typeof parts)[number]) => {
    const body = file.slice(part.start, part.end)
    for (let attempt = 0; ; attempt++) {
      stop.signal.throwIfAborted()
      try {
        const url = await urlFor(part.partNumber)
        const etag = await putPart(url, body, stop.signal, (bytes) => {
          loaded.set(part.partNumber, bytes)
          report()
        })
        etags.set(part.partNumber, etag)
        loaded.set(part.partNumber, body.size)
        report()
        return
      } catch (err) {
        if (stop.signal.aborted || attempt >= retries) throw err
        loaded.set(part.partNumber, 0)
        // Get a fresh URL in case the old one expired.
        urls.delete(part.partNumber)
        await sleep(500 * 2 ** attempt, stop.signal)
      }
    }
  }

  let next = 0
  const worker = async () => {
    while (next < parts.length) {
      const part = parts[next++]
      await uploadPart(part)
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, parts.length) }, () =>
        worker().catch((err) => {
          stop.abort(err)
          throw err
        }),
      ),
    )
  } catch (err) {
    stop.abort(err)
    await options.abort({ key, uploadId }).catch(() => {})
    throw options.signal?.aborted ? options.signal.reason : err
  } finally {
    options.signal?.removeEventListener('abort', onOuterAbort)
  }

  return options.complete({
    key,
    uploadId,
    parts: parts.map((p) => ({
      partNumber: p.partNumber,
      etag: etags.get(p.partNumber)!,
    })),
  })
}

/** PUTs one part and returns its ETag. Uses XMLHttpRequest for upload progress where available. */
function putPart(
  url: string,
  body: Blob,
  signal: AbortSignal,
  onProgress: (bytes: number) => void,
): Promise<string> {
  if (typeof XMLHttpRequest === 'undefined') {
    // Non-browser environments (tests, workers without XHR): no per-byte progress.
    return fetch(url, { method: 'PUT', body, signal }).then(async (res) => {
      if (!res.ok) {
        throw new Error(
          `Part upload failed: S3 answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
        )
      }
      return readEtag(res.headers.get('ETag'))
    })
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    signal.addEventListener('abort', onAbort)
    const done = () => signal.removeEventListener('abort', onAbort)
    xhr.open('PUT', url)
    xhr.upload.onprogress = (e) => onProgress(e.loaded)
    xhr.onload = () => {
      done()
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(
          new Error(
            `Part upload failed: S3 answered ${xhr.status}: ${xhr.responseText.slice(0, 300)}`,
          ),
        )
        return
      }
      try {
        resolve(readEtag(xhr.getResponseHeader('ETag')))
      } catch (err) {
        reject(err)
      }
    }
    xhr.onerror = () => {
      done()
      reject(new Error('Part upload failed: network error (check the bucket CORS settings)'))
    }
    xhr.onabort = () => {
      done()
      reject(signal.reason ?? new Error('Part upload aborted'))
    }
    xhr.send(body)
  })
}

function readEtag(etag: string | null): string {
  if (!etag) {
    throw new Error(
      'S3 response has no readable ETag header. Add "ETag" to ExposeHeaders in the bucket CORS configuration.',
    )
  }
  return etag
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
