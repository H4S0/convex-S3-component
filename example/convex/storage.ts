import { components } from './_generated/api'
// In your own app this would be: import { S3Storage } from '@hasoo/convex-s3'
import { S3Storage, type S3Config } from '../../src/client'

// Settings for the local RustFS server started by `pnpm dev`
// (see example/scripts/local-s3.mjs). These are public defaults.
const LOCAL_S3: S3Config = {
  bucket: 'convex-s3-demo',
  region: 'us-east-1',
  accessKeyId: 'rustfsadmin',
  secretAccessKey: 'rustfsadmin',
  endpoint: 'http://localhost:9000',
  publicBaseUrl: 'http://localhost:9000/convex-s3-demo',
}

/**
 * True when no S3_BUCKET env var is set on the deployment. Then the demo talks
 * to the local RustFS server. Set the S3_* env vars (see the README) to point
 * the same demo at AWS S3, Cloudflare R2 or any other S3-compatible service.
 */
export function usingLocalS3() {
  return !process.env.S3_BUCKET
}

// Built per call rather than at module load, so pushing code never fails
// because S3 settings are missing.
export function getStorage() {
  return new S3Storage(components.s3, usingLocalS3() ? LOCAL_S3 : undefined)
}
