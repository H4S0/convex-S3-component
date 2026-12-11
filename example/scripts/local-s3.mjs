#!/usr/bin/env node
// Starts a local S3-compatible server (RustFS) for the example app, then makes
// sure the demo bucket exists with CORS and public-read access.
//
//   node example/scripts/local-s3.mjs            # auto: Docker if running, else native binary
//   node example/scripts/local-s3.mjs --docker   # force Docker
//   node example/scripts/local-s3.mjs --native   # force the native binary (no Docker needed)
//   node example/scripts/local-s3.mjs --stop     # stop the Docker container
//
// LOCAL_S3_MODE=docker|native|auto works too.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import {
  CreateBucketCommand,
  HeadBucketCommand,
  ListBucketsCommand,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { Unzip, UnzipInflate } from 'fflate'

// Keep these in sync with example/docker-compose.yml and example/convex/files.ts.
const RUSTFS_VERSION = '1.0.7'
const API_PORT = 9000
const CONSOLE_PORT = 9001
const ACCESS_KEY = 'rustfsadmin'
const SECRET_KEY = 'rustfsadmin'
const BUCKET = 'convex-s3-demo'
const ENDPOINT = `http://localhost:${API_PORT}`

// Release assets for RustFS 1.0.7 and their SHA-256 hashes, copied from the
// release's SHA256SUMS. The download is refused if the hash doesn't match.
const ASSETS = {
  'win32-x64': {
    file: 'rustfs-windows-x86_64-v1.0.7.zip',
    sha256: 'd8f58a799836d964bd16440a042028d870130288b7c0c0924471983027d8dce8',
  },
  'darwin-arm64': {
    file: 'rustfs-macos-aarch64-v1.0.7.zip',
    sha256: '4b8c7cf06c9b1c640bf48efdb92f0ab6857cac2836f591f3642c81d2d2f0813f',
  },
  'linux-x64': {
    file: 'rustfs-linux-x86_64-musl-v1.0.7.zip',
    sha256: 'c90a40ba8cdc1468c71029a4d65fdd13449720183d3a8e00bc61ab09fcd448a5',
  },
  'linux-arm64': {
    file: 'rustfs-linux-aarch64-musl-v1.0.7.zip',
    sha256: 'e2c6d45105dd05df2f35547fbebfacf40dfba6ec4f8c31b86e30934faea79e76',
  },
}

const exampleDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const stateDir = join(exampleDir, '.local-s3')
const composeFile = join(exampleDir, 'docker-compose.yml')

const log = (msg) => console.log(`[local-s3] ${msg}`)

const s3 = new S3Client({
  region: 'us-east-1',
  endpoint: ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
  maxAttempts: 1,
})

function pickMode() {
  const args = process.argv.slice(2)
  if (args.includes('--docker')) return 'docker'
  if (args.includes('--native')) return 'native'
  const env = process.env.LOCAL_S3_MODE
  if (env === 'docker' || env === 'native') return env
  return dockerAvailable() ? 'docker' : 'native'
}

function dockerAvailable() {
  const result = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    stdio: 'ignore',
    timeout: 15_000,
  })
  return result.status === 0
}

/** Returns 'up', 'down', or 'foreign' (something else is on the port). */
async function probe() {
  try {
    await s3.send(new ListBucketsCommand({}))
    return 'up'
  } catch (err) {
    const code = err?.code ?? err?.cause?.code
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || err?.name === 'TimeoutError') {
      return 'down'
    }
    // An HTTP answer that isn't a successful ListBuckets: the port is taken by
    // a server with other credentials, or by something that isn't S3.
    if (err?.$metadata?.httpStatusCode) return 'foreign'
    return 'down'
  }
}

async function waitForS3(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await probe()
    if (state === 'up') return
    if (state === 'foreign') {
      throw new Error(
        `Port ${API_PORT} answers, but not with the demo credentials. Stop whatever is using it, then try again.`,
      )
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`RustFS did not become ready on ${ENDPOINT} within ${timeoutMs / 1000}s`)
}

async function setupBucket() {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: BUCKET }))
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }))
    log(`created bucket "${BUCKET}"`)
  }

  // Browsers upload straight to S3 from the Vite dev server, so the bucket
  // must allow cross-origin requests. ETag is exposed for multipart uploads.
  await s3.send(
    new PutBucketCorsCommand({
      Bucket: BUCKET,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: ['*'],
            AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD', 'DELETE'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    }),
  )

  // Anyone can read objects, so the stable publicUrl works in <img> tags.
  // Fine for a local playground; don't copy this to a real bucket by accident.
  await s3.send(
    new PutBucketPolicyCommand({
      Bucket: BUCKET,
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: ['*'] },
            Action: ['s3:GetObject'],
            Resource: [`arn:aws:s3:::${BUCKET}/*`],
          },
        ],
      }),
    }),
  )
}

function printReady(mode) {
  log(`ready (${mode})`)
  log(`  S3 API:   ${ENDPOINT}`)
  log(`  Console:  http://localhost:${CONSOLE_PORT}  (login ${ACCESS_KEY} / ${SECRET_KEY})`)
  log(`  Bucket:   ${BUCKET}`)
}

// ---------- Docker ----------

function docker(args, opts = {}) {
  return spawnSync('docker', ['compose', '-f', composeFile, ...args], {
    stdio: 'inherit',
    ...opts,
  })
}

async function runDocker() {
  log('starting RustFS with Docker')
  const up = docker(['up', '-d', '--wait'])
  if (up.status !== 0) throw new Error('docker compose up failed')
  await waitForS3()
  await setupBucket()
  printReady('docker')
  log('the container keeps running in the background; stop it with: pnpm s3:stop')
}

// ---------- Native binary ----------

async function ensureBinary() {
  const key = `${process.platform}-${process.arch}`
  const asset = ASSETS[key]
  if (!asset) {
    throw new Error(
      `RustFS has no prebuilt binary for ${key}. Start Docker and run again, ` +
        `or install RustFS yourself (https://docs.rustfs.com/en/installation) and run it on port ${API_PORT}.`,
    )
  }

  const binDir = join(stateDir, 'bin', RUSTFS_VERSION)
  const exe = join(binDir, process.platform === 'win32' ? 'rustfs.exe' : 'rustfs')
  if (existsSync(exe)) return exe

  mkdirSync(binDir, { recursive: true })
  const url = `https://github.com/rustfs/rustfs/releases/download/${RUSTFS_VERSION}/${asset.file}`
  const zipPath = join(binDir, `${asset.file}.part`)

  log(`downloading RustFS ${RUSTFS_VERSION} (${asset.file}, about 120 MB, one time only)`)
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`)

  const total = Number(res.headers.get('content-length')) || 0
  const hash = createHash('sha256')
  let received = 0
  let lastPct = -10
  const body = Readable.fromWeb(res.body)
  body.on('data', (chunk) => {
    hash.update(chunk)
    received += chunk.length
    const pct = total ? Math.floor((received / total) * 100) : 0
    if (total && pct >= lastPct + 10) {
      lastPct = pct
      log(`  ${pct}%`)
    }
  })
  await pipeline(body, createWriteStream(zipPath))

  const digest = hash.digest('hex')
  if (digest !== asset.sha256) {
    rmSync(zipPath, { force: true })
    throw new Error(`checksum mismatch for ${asset.file}: expected ${asset.sha256}, got ${digest}`)
  }

  log('checksum OK, extracting')
  await extractBinary(zipPath, exe)
  rmSync(zipPath, { force: true })
  if (process.platform !== 'win32') chmodSync(exe, 0o755)
  return exe
}

function extractBinary(zipPath, exe) {
  const wanted = process.platform === 'win32' ? 'rustfs.exe' : 'rustfs'
  const tmp = `${exe}.part`
  return new Promise((resolve, reject) => {
    let found = false
    const unzip = new Unzip()
    unzip.register(UnzipInflate)
    unzip.onfile = (file) => {
      if (file.name.split('/').pop() !== wanted) return
      found = true
      const out = createWriteStream(tmp)
      out.on('error', reject)
      out.on('finish', () => {
        renameSync(tmp, exe)
        resolve()
      })
      file.ondata = (err, chunk, final) => {
        if (err) return reject(err)
        out.write(chunk)
        if (final) out.end()
      }
      file.start()
    }
    const input = createReadStream(zipPath)
    input.on('data', (chunk) => {
      try {
        unzip.push(chunk)
      } catch (err) {
        reject(err)
      }
    })
    input.on('end', () => {
      try {
        unzip.push(new Uint8Array(0), true)
      } catch (err) {
        return reject(err)
      }
      // When found, the output stream's 'finish' handler resolves the promise.
      if (!found) reject(new Error(`${wanted} not found in ${zipPath}`))
    })
    input.on('error', reject)
  })
}

async function runNative() {
  const exe = await ensureBinary()
  const dataDir = join(stateDir, 'data')
  mkdirSync(dataDir, { recursive: true })

  log(`starting RustFS ${RUSTFS_VERSION} natively (data in example/.local-s3/data)`)
  const child = spawn(exe, ['server', dataDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RUSTFS_ADDRESS: `127.0.0.1:${API_PORT}`,
      RUSTFS_CONSOLE_ENABLE: 'true',
      RUSTFS_CONSOLE_ADDRESS: `127.0.0.1:${CONSOLE_PORT}`,
      RUSTFS_ACCESS_KEY: ACCESS_KEY,
      RUSTFS_SECRET_KEY: SECRET_KEY,
      RUSTFS_CORS_ALLOWED_ORIGINS: '*',
      RUSTFS_OBS_LOGGER_LEVEL: process.env.RUSTFS_OBS_LOGGER_LEVEL ?? 'warn',
    },
  })

  // RustFS is chatty; only show its output if it fails to start or on request.
  const output = []
  const collect = (chunk) => {
    if (process.env.LOCAL_S3_VERBOSE) process.stdout.write(chunk)
    else output.push(chunk)
    if (output.length > 200) output.shift()
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)

  const exited = new Promise((resolve) => child.on('exit', resolve))
  const stop = () => {
    if (child.exitCode === null) child.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('exit', stop)

  try {
    await Promise.race([
      waitForS3(),
      exited.then((code) => {
        throw new Error(`RustFS exited with code ${code}`)
      }),
    ])
  } catch (err) {
    process.stderr.write(Buffer.concat(output.map((c) => Buffer.from(c))))
    stop()
    throw err
  }

  await setupBucket()
  printReady('native')
  log('press Ctrl+C to stop')
  const code = await exited
  log(`RustFS stopped (exit code ${code})`)
}

// ---------- main ----------

async function main() {
  if (process.argv.includes('--stop')) {
    docker(['down'])
    return
  }

  const state = await probe()
  if (state === 'up') {
    log(`an S3 server with the demo credentials is already running on ${ENDPOINT}; reusing it`)
    await setupBucket()
    printReady('existing')
    return
  }
  if (state === 'foreign') {
    throw new Error(
      `Port ${API_PORT} is taken by something that doesn't accept the demo credentials. Free the port and try again.`,
    )
  }

  const mode = pickMode()
  if (mode === 'docker') await runDocker()
  else await runNative()
}

main().catch((err) => {
  console.error(`[local-s3] ${err.message ?? err}`)
  process.exit(1)
})
