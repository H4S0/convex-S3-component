import { useEffect, useRef, useState } from 'react'
import { useAction, useQuery } from 'convex/react'
import { api } from '../convex/_generated/api'
// In your own app this would be: import { uploadMultipart } from '@hasoo/convex-s3/browser'
import { uploadMultipart } from '../../src/browser'

type StoredFile = {
  key: string
  bucket: string
  contentType?: string
  size?: number
  publicUrl: string
}

type UploadMode = 'put' | 'post'

type UploadStatus = {
  id: string
  name: string
  state: 'uploading' | 'done' | 'error'
  message?: string
}

export function App() {
  const info = useQuery(api.files.info)
  const files = useQuery(api.files.listFiles)

  return (
    <main>
      <header>
        <h1>convex-s3 playground</h1>
        {info && (
          <p className="muted">
            {info.local ? 'Local RustFS' : 'Remote S3'} · <code>{info.endpoint}</code> · bucket{' '}
            <code>{info.bucket}</code>
            {info.local && (
              <>
                {' '}
                · <a href="http://localhost:9001" target="_blank" rel="noreferrer">open console</a>
              </>
            )}
          </p>
        )}
      </header>

      <Uploader />

      <LargeUploader />

      <section>
        <h2>Files {files && <span className="muted">({files.length})</span>}</h2>
        {files === undefined ? (
          <p className="muted">Loading…</p>
        ) : files.length === 0 ? (
          <p className="muted">No files yet. Upload something above.</p>
        ) : (
          <div className="grid">
            {files.map((file) => (
              <FileCard key={file.key} file={file} />
            ))}
          </div>
        )}
      </section>
    </main>
  )
}

function Uploader() {
  const generateUploadUrl = useAction(api.files.generateUploadUrl)
  const saveFile = useAction(api.files.saveFile)
  const generateUploadPost = useAction(api.files.generateUploadPost)
  const [mode, setMode] = useState<UploadMode>('put')
  const [lieAboutType, setLieAboutType] = useState(false)
  const [uploads, setUploads] = useState<UploadStatus[]>([])
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const update = (id: string, patch: Partial<UploadStatus>) =>
    setUploads((list) => list.map((u) => (u.id === id ? { ...u, ...patch } : u)))

  async function uploadOne(file: File) {
    const id = crypto.randomUUID()
    setUploads((list) => [{ id, name: file.name, state: 'uploading' }, ...list])
    try {
      const contentType = file.type || 'application/octet-stream'
      if (mode === 'post') {
        const key = await uploadWithLimits(file, contentType, generateUploadPost, lieAboutType)
        await saveFile({ key })
        update(id, { state: 'done' })
        return
      }
      // 1. Ask Convex for a presigned PUT URL.
      const { key, url } = await generateUploadUrl({ fileName: file.name, contentType })
      // 2. Upload the bytes straight to S3. Convex never sees them.
      const res = await fetch(url, {
        method: 'PUT',
        body: file,
        headers: { 'Content-Type': contentType },
      })
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`S3 answered ${res.status}: ${body.slice(0, 300)}`)
      }
      // 3. Record the file in the component's metadata table.
      await saveFile({ key })
      update(id, { state: 'done' })
    } catch (err) {
      update(id, { state: 'error', message: err instanceof Error ? err.message : String(err) })
    }
  }

  function handleFiles(list: FileList | null) {
    if (!list) return
    for (const file of Array.from(list)) void uploadOne(file)
  }

  return (
    <section>
      <UploadModePicker
        mode={mode}
        onModeChange={setMode}
        lieAboutType={lieAboutType}
        onLieAboutTypeChange={setLieAboutType}
      />
      <div
        className={`dropzone ${dragging ? 'dragging' : ''}`}
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          handleFiles(e.dataTransfer.files)
        }}
      >
        <strong>Drop files here</strong> or click to choose
        <span className="muted">Images, video, audio, PDF, text and JSON get a preview</span>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            handleFiles(e.target.files)
            e.target.value = ''
          }}
        />
      </div>
      {uploads.length > 0 && (
        <ul className="uploads">
          {uploads.map((u) => (
            <li key={u.id} className={u.state}>
              <span>{u.name}</span>
              <span>
                {u.state === 'uploading' ? 'uploading…' : u.state === 'done' ? 'uploaded' : u.message}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

type LargeUpload = {
  name: string
  state: 'uploading' | 'done' | 'error' | 'cancelled'
  fraction: number
  parts: string
  message?: string
}

/** Uploads one big file in parts (multipart upload) with a progress bar. */
function LargeUploader() {
  const createUpload = useAction(api.files.createMultipartUpload)
  const getPartUrls = useAction(api.files.getMultipartPartUrls)
  const completeUpload = useAction(api.files.completeMultipartUpload)
  const abortUpload = useAction(api.files.abortMultipartUpload)
  const [upload, setUpload] = useState<LargeUpload>()
  const controller = useRef<AbortController>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)

  async function start(file: File) {
    const abort = new AbortController()
    controller.current = abort
    setUpload({ name: file.name, state: 'uploading', fraction: 0, parts: '' })
    const contentType = file.type || 'application/octet-stream'
    try {
      await uploadMultipart(file, {
        create: () => createUpload({ fileName: file.name, contentType }),
        getPartUrls,
        complete: completeUpload,
        abort: abortUpload,
        signal: abort.signal,
        onProgress: (p) =>
          setUpload((u) =>
            u && {
              ...u,
              fraction: p.fraction,
              parts: `${p.completedParts}/${p.totalParts} parts`,
            },
          ),
      })
      setUpload((u) => u && { ...u, state: 'done', fraction: 1 })
    } catch (err) {
      setUpload(
        (u) =>
          u && {
            ...u,
            state: abort.signal.aborted ? 'cancelled' : 'error',
            message: err instanceof Error ? err.message : String(err),
          },
      )
    }
  }

  const busy = upload?.state === 'uploading'
  return (
    <section className="large-upload">
      <h2>Large file (multipart upload)</h2>
      <p className="muted">
        The browser sends the file to S3 in 8 MiB parts, 4 at a time, and retries failed parts.
        Try a file of 20 MB or more.
      </p>
      <div className="actions">
        <button disabled={busy} onClick={() => inputRef.current?.click()}>
          Choose a large file
        </button>
        {busy && <button onClick={() => controller.current?.abort()}>Cancel</button>}
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) void start(file)
          e.target.value = ''
        }}
      />
      {upload && (
        <div className={`large-progress ${upload.state}`}>
          <span>{upload.name}</span>
          <progress value={upload.fraction} max={1} />
          <span>
            {upload.state === 'uploading'
              ? `${Math.round(upload.fraction * 100)}% · ${upload.parts}`
              : upload.state === 'done'
                ? 'uploaded'
                : upload.state === 'cancelled'
                  ? 'cancelled'
                  : upload.message}
          </span>
        </div>
      )}
    </section>
  )
}

function UploadModePicker(props: {
  mode: UploadMode
  onModeChange: (mode: UploadMode) => void
  lieAboutType: boolean
  onLieAboutTypeChange: (value: boolean) => void
}) {
  return (
    <fieldset className="mode">
      <legend>Upload mode</legend>
      <label>
        <input
          type="radio"
          name="upload-mode"
          checked={props.mode === 'put'}
          onChange={() => props.onModeChange('put')}
        />
        Normal upload <span className="muted">(presigned PUT, any file)</span>
      </label>
      <label>
        <input
          type="radio"
          name="upload-mode"
          checked={props.mode === 'post'}
          onChange={() => props.onModeChange('post')}
        />
        Upload with limits{' '}
        <span className="muted">(presigned POST: max 1 MB, <code>image/*</code> only, enforced by S3)</span>
      </label>
      {props.mode === 'post' && (
        <label className="sub">
          <input
            type="checkbox"
            checked={props.lieAboutType}
            onChange={(e) => props.onLieAboutTypeChange(e.target.checked)}
          />
          Tamper: ask Convex to sign <code>image/png</code>, then send the file&apos;s real type{' '}
          <span className="muted">(S3 should refuse non-PNG files)</span>
        </label>
      )}
    </fieldset>
  )
}

/**
 * Presigned POST upload. The browser deliberately doesn't check the size or
 * type itself, so you can see S3 (or the library, before signing) refuse it.
 * Returns the object key.
 */
async function uploadWithLimits(
  file: File,
  contentType: string,
  generateUploadPost: (args: { fileName: string; contentType: string }) => Promise<{
    url: string
    fields: Record<string, string>
    key: string
  }>,
  lieAboutType: boolean,
): Promise<string> {
  let post
  try {
    // 1. Ask Convex for a signed POST policy. A disallowed type fails here.
    post = await generateUploadPost({
      fileName: file.name,
      contentType: lieAboutType ? 'image/png' : contentType,
    })
  } catch (err) {
    throw new Error(`Refused before signing: ${convexErrorMessage(err)}`)
  }
  // 2. POST the form straight to S3: signed fields first, the file last.
  const form = new FormData()
  for (const [name, value] of Object.entries(post.fields)) form.append(name, value)
  if (lieAboutType) form.set('Content-Type', contentType)
  form.append('file', file)
  const res = await fetch(post.url, { method: 'POST', body: form })
  if (!res.ok) throw new Error(s3ErrorMessage(res.status, await res.text()))
  return post.key
}

/** Pulls the thrown message out of a Convex action error. */
function convexErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.match(/Uncaught Error: (.*)/)?.[1] ?? message
}

/** Turns an S3 XML error into one readable line. */
function s3ErrorMessage(status: number, body: string): string {
  const xml = new DOMParser().parseFromString(body, 'application/xml')
  const code = xml.querySelector('Code')?.textContent
  const message = xml.querySelector('Message')?.textContent
  if (!code) return `S3 refused the upload (${status}): ${body.slice(0, 300)}`
  return `S3 refused the upload (${status} ${code})${message ? `: ${message}` : ''}`
}

function FileCard({ file }: { file: StoredFile }) {
  const getDownloadUrl = useAction(api.files.getDownloadUrl)
  const deleteFile = useAction(api.files.deleteFile)
  const [deleting, setDeleting] = useState(false)
  const name = file.key.split('/').pop() ?? file.key

  async function remove() {
    if (!window.confirm(`Delete ${name} from S3?`)) return
    setDeleting(true)
    try {
      await deleteFile({ key: file.key })
    } catch (err) {
      setDeleting(false)
      window.alert(`Delete failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function openSigned(download: boolean) {
    // Open the tab first so popup blockers allow it, then point it at the URL.
    const tab = window.open('', '_blank')
    const url = await getDownloadUrl({ key: file.key, download })
    if (tab) tab.location.href = url
    else window.location.href = url
  }

  return (
    <article className="card">
      <div className="preview">
        <Preview file={file} />
      </div>
      <div className="meta">
        <strong title={file.key}>{name}</strong>
        <span className="muted">
          {file.contentType ?? 'unknown type'} · {formatSize(file.size)}
        </span>
        <div className="actions">
          <a href={file.publicUrl} target="_blank" rel="noreferrer">
            Public URL
          </a>
          <button onClick={() => void openSigned(false)}>Signed URL</button>
          <button onClick={() => void openSigned(true)}>Download</button>
          <button className="danger" disabled={deleting} onClick={() => void remove()}>
            {deleting ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </article>
  )
}

function Preview({ file }: { file: StoredFile }) {
  const type = file.contentType ?? ''
  if (type.startsWith('image/')) return <img src={file.publicUrl} alt={file.key} loading="lazy" />
  if (type.startsWith('video/')) return <video src={file.publicUrl} controls preload="metadata" />
  if (type.startsWith('audio/')) return <audio src={file.publicUrl} controls preload="metadata" />
  if (type === 'application/pdf') return <iframe src={file.publicUrl} title={file.key} />
  if (type.startsWith('text/') || type === 'application/json' || type.endsWith('+json')) {
    return <TextPreview url={file.publicUrl} json={type.includes('json')} />
  }
  return <div className="placeholder">{(file.key.split('.').pop() ?? 'file').toUpperCase()}</div>
}

function TextPreview({ url, json }: { url: string; json: boolean }) {
  const [text, setText] = useState<string>()
  useEffect(() => {
    let cancelled = false
    // Range keeps big files from being downloaded just for a preview.
    fetch(url, { headers: { Range: 'bytes=0-4095' } })
      .then((r) => r.text())
      .then((body) => {
        if (cancelled) return
        if (json) {
          try {
            body = JSON.stringify(JSON.parse(body), null, 2)
          } catch {
            // Partial or invalid JSON: show it as it is.
          }
        }
        setText(body)
      })
      .catch((err) => !cancelled && setText(`Could not load preview: ${err}`))
    return () => {
      cancelled = true
    }
  }, [url, json])
  return <pre>{text ?? 'Loading…'}</pre>
}

function formatSize(bytes?: number) {
  if (bytes === undefined) return 'unknown size'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
