import { useEffect, useRef, useState } from 'react'
import { useAction, useQuery } from 'convex/react'
import { api } from '../convex/_generated/api'

type StoredFile = {
  key: string
  bucket: string
  contentType?: string
  size?: number
  publicUrl: string
}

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
