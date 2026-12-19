# @hasoo/convex-s3

[![npm version](https://img.shields.io/npm/v/%40hasoo%2Fconvex-s3)](https://www.npmjs.com/package/@hasoo/convex-s3)

[npm package](https://www.npmjs.com/package/@hasoo/convex-s3)

A [Convex component](https://www.convex.dev/components/hasoo/convex-s3) for integrating Amazon S3 file storage into your Convex backend. It generates presigned upload and download URLs so your clients can talk to S3 directly without proxying files through your server.

---

## Install

```bash
npm install @hasoo/convex-s3
```

---

## Features

- Generate presigned upload URLs for direct-to-S3 uploads
- Generate presigned download URLs for time-limited access
- Presigned POST uploads where S3 enforces a maximum file size and content type
- Set upload cache headers like `Cache-Control`
- Multipart uploads for large files, with a dependency-free browser helper (progress, retries, abort)
- Return a stable object URL alongside the signed upload URL
- Record file metadata (size, content type) read from S3 itself
- Delete objects from S3, one at a time or in bulk, together with their metadata
- Works natively as a Convex component
- Built with the official AWS SDK v3

---

## Prerequisites

- A [Convex](https://www.convex.dev/) project
- An AWS account with an S3 bucket
- AWS IAM credentials with `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` permissions

## Setup

### 1. Register the component

In your `convex/convex.config.ts`:

```ts
import { defineApp } from "convex/server";
import s3 from "@hasoo/convex-s3/convex.config.js";

const app = defineApp();
app.use(s3);

export default app;
```

If you need the packaged component API type in your app:

```ts
import type { ComponentApi } from "@hasoo/convex-s3/_generated/component.js";
```

### 2. Set environment variables

Add the following environment variables to your Convex dashboard or `.env.local`:

| Variable | Description |
|---|---|
| `S3_ACCESS_KEY_ID` | Your AWS access key ID |
| `S3_SECRET_ACCESS_KEY` | Your AWS secret access key |
| `S3_REGION` | The AWS region your bucket is in, for example `us-east-1` |
| `S3_BUCKET` | The name of your S3 bucket |
| `S3_PUBLIC_BASE_URL` | Optional stable base URL, such as a CloudFront domain. Required when `S3_ENDPOINT` is set |
| `S3_DEFAULT_CACHE_CONTROL` | Optional default `Cache-Control` header for uploads |
| `S3_ENDPOINT` | Optional custom endpoint URL, for S3-compatible providers (e.g. Cloudflare R2, MinIO). Requires `S3_PUBLIC_BASE_URL` to also be set, since the public access URL format is provider-specific and can't be derived from the API endpoint |

---

## Usage

### Generate a presigned upload URL

Use this to let a client upload a file directly to S3 while setting cache headers on the object.

The component doesn't expose upload functions to clients by itself: you write your own action that uses `S3Storage`, so you decide who may upload and which keys they get. For example, in `convex/files.ts`:

```ts
import { v } from "convex/values";
import { action } from "./_generated/server";
import { components } from "./_generated/api";
import { S3Storage } from "@hasoo/convex-s3";

// Reads the S3_* environment variables. Built per call rather than at module
// load, so deploying doesn't fail while the variables aren't set yet.
const storage = () => new S3Storage(components.s3);

export const generateUploadUrl = action({
  args: { fileName: v.string(), contentType: v.string() },
  handler: async (ctx, { fileName, contentType }) => {
    // Check ctx.auth here: this action is public.
    const safeName = fileName.replace(/[^\w.-]+/g, "_");
    return storage().generateUploadUrl({
      key: `uploads/${crypto.randomUUID()}-${safeName}`,
      contentType,
      cacheControl: "public, max-age=31536000, immutable",
    });
  },
});

// Call after the upload succeeds, to record the file in the component's table.
export const saveFile = action({
  args: { key: v.string(), contentType: v.string(), size: v.number() },
  handler: async (ctx, { key, contentType, size }) => {
    await storage().syncMetadata(ctx, key, { contentType, size });
  },
});
```

Then upload from the client. `Content-Type` and `Cache-Control` are part of the signature, so send the same values you passed to `generateUploadUrl`:

```ts
import { useAction } from "convex/react";
import { api } from "../convex/_generated/api";

function UploadButton({ file }: { file: File }) {
  const getUploadUrl = useAction(api.files.generateUploadUrl);
  const saveFile = useAction(api.files.saveFile);

  async function handleUpload() {
    const { key, url, publicUrl } = await getUploadUrl({
      fileName: file.name,
      contentType: file.type,
    });

    const res = await fetch(url, {
      method: "PUT",
      body: file,
      headers: {
        "Content-Type": file.type,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);

    await saveFile({ key, contentType: file.type, size: file.size });
    console.log("Stable object URL:", publicUrl);
  }

  return <button onClick={handleUpload}>Upload</button>;
}
```

### Upload with size and type limits (presigned POST)

A presigned PUT URL can't limit the file size: whoever holds the URL can upload a file of any size. `generateUploadPost` signs a [POST policy](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html) instead, and S3 itself refuses uploads that break it.

In your Convex backend:

```ts
import { v } from "convex/values";
import { action } from "./_generated/server";
import { components } from "./_generated/api";
import { S3Storage } from "@hasoo/convex-s3";

const storage = new S3Storage(components.s3);

export const generateAvatarUpload = action({
  args: { contentType: v.string() },
  handler: async (ctx, { contentType }) => {
    // Check who is uploading here.
    return storage.generateUploadPost({
      key: `avatars/${crypto.randomUUID()}`,
      contentType,
      maxSize: 1024 * 1024, // 1 MB
      allowedContentTypes: ["image/*"],
    });
  },
});
```

In the browser, send the returned `fields` as a form, **with the file last** (S3 ignores fields after the file):

```ts
const { url, fields, key, publicUrl } = await generateAvatarUpload({
  contentType: file.type,
});

const form = new FormData();
for (const [name, value] of Object.entries(fields)) form.append(name, value);
form.append("file", file); // must be the last field

const res = await fetch(url, { method: "POST", body: form });
if (!res.ok) {
  // For example 400 EntityTooLarge when the file is over maxSize.
  throw new Error(`Upload refused: ${res.status} ${await res.text()}`);
}
```

Don't set a `Content-Type` header on the request: the browser sets `multipart/form-data` with the right boundary.

| Option | Default | Description |
|---|---|---|
| `contentType` | required | The file's content type. Signed as an exact `Content-Type` condition |
| `maxSize` | required | Largest accepted file, in bytes |
| `minSize` | `1` | Smallest accepted file, in bytes. The default refuses empty files |
| `allowedContentTypes` | any | Types the caller may ask for: exact (`application/pdf`) or wildcards (`image/*`). Parameters such as `; charset=utf-8` and letter case are ignored |
| `key` | random UUID | Object key |
| `cacheControl` | `defaultCacheControl` | `Cache-Control` stored with the object |
| `contentDisposition` | none | `Content-Disposition` stored with the object |
| `expiresIn` | `300` | Seconds the form can be used |

It returns `{ url, fields, key, publicUrl }`.

A POST policy can only hold one exact content type, so `allowedContentTypes` is checked by the library before signing: a type that isn't allowed throws, and nothing is signed. The requested type is then signed exactly, so the browser can't switch it afterwards. S3 also refuses the form if any signed field (`key`, `Content-Type`, …) is changed, or if a field the policy doesn't list is added.

The type is what the client says it is (`file.type` comes from the file extension), not a check of the file's bytes.

#### POST or PUT?

| | `generateUploadPost` (POST) | `generateUploadUrl` (PUT) |
|---|---|---|
| Size limit enforced by S3 | Yes, `minSize`/`maxSize` | No |
| Content type locked | Yes | Only if you pass `contentType` |
| Browser request | `multipart/form-data` form | Raw body |

Use POST for uploads from users you don't fully trust (avatars, attachments), where an unlimited file size is a problem. Use PUT when you trust the uploader or need a raw-body upload.

The bucket's CORS configuration must allow `POST` for browser uploads (see [CORS Configuration](#cors-configuration)). The IAM permission is the same `s3:PutObject` that PUT uploads need.

### Generate a presigned download URL

Use this when you need secure, expiring access to a stored file:

```ts
const url = await storage.getSignedUrl("uploads/example.png", {
  expiresIn: 3600,
  responseContentDisposition: 'inline; filename="example.png"',
});
```

### Record metadata after an upload

After the browser's upload to S3 succeeds, call `syncMetadata` from an action to store the file in the component's metadata table. It sends a `HEAD` request to S3 and stores the size and content type S3 reports, so a client can't record a fake size or type:

```ts
export const saveFile = action({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const { size, contentType } = await storage.syncMetadata(ctx, key);
  },
});
```

The optional third argument (`{ contentType, size }`) is only used for a value S3 doesn't return. If the object doesn't exist (for example the upload failed), `syncMetadata` throws and stores nothing.

### Delete files

`deleteObject` deletes the object from S3 and then its metadata row. It talks to S3, so it must run in an action:

```ts
export const deleteFile = action({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    await storage.deleteObject(ctx, key);
  },
});
```

Deleting a key that doesn't exist is not an error.

To delete many files at once, use `deleteObjects`. It sends S3 `DeleteObjects` requests of up to 1000 keys each, removes the metadata rows of the deleted keys, and tells you what happened:

```ts
const { deleted, failed } = await storage.deleteObjects(ctx, [
  "uploads/a.png",
  "uploads/b.png",
]);
// deleted: string[]
// failed: { key: string; code?: string; message: string }[]
```

Keys in `failed` keep their metadata row, so you can retry them. S3 reports keys that didn't exist as deleted.

### Upgrading to 0.5.0 (breaking change)

- `deleteObject(ctx, key)` now really deletes the object from S3. Before 0.5.0 it only removed the metadata row and the file stayed in the bucket. Because it now calls S3, `ctx` must be an **action** ctx: move calls out of mutations into actions.
- Your S3 credentials need `s3:DeleteObject` (see the IAM policy below).
- `syncMetadata(ctx, key, metadata?)` now reads size and content type from S3 and prefers those over the values you pass. The `metadata` argument is optional. It throws if the object doesn't exist in S3.

### Use stable object URLs for caching

For browser or CDN caching, prefer stable object URLs and versioned object keys:

```ts
import { S3Storage } from "@hasoo/convex-s3";

const storage = new S3Storage(component, {
  bucket: process.env.S3_BUCKET,
  region: process.env.S3_REGION,
  accessKeyId: process.env.S3_ACCESS_KEY_ID,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  endpoint: process.env.S3_ENDPOINT,
  publicBaseUrl: "https://cdn.example.com",
  defaultCacheControl: "public, max-age=31536000, immutable",
});

const { key, publicUrl } = await storage.generateUploadUrl({
  key: `assets/${buildHash}/logo.png`,
});
```

`publicUrl` stays the same for a given object key, which makes it a much better cache key than a presigned download URL that rotates over time.

### Upload large files (multipart)

A single presigned PUT is limited to 5 GB and can't resume or show per-part progress. For large files, use a multipart upload: the browser splits the file into parts and uploads them straight to S3 in parallel, each with its own presigned URL. Convex only starts, signs and finishes the upload; the bytes never pass through it.

The flow:

1. `createMultipartUpload(ctx, { key?, contentType, cacheControl?, contentDisposition? })` starts the upload and returns `{ key, uploadId }`. The upload is recorded in the component's `uploads` table.
2. `getMultipartPartUrls({ key, uploadId, partNumbers, expiresIn? })` returns a presigned `PUT` URL per part number (1 to 10,000; URLs last 1 hour by default).
3. The browser `PUT`s each part and reads the `ETag` response header. Every part except the last must be **at least 5 MiB**, or S3 rejects the upload when it is completed.
4. `completeMultipartUpload(ctx, { key, uploadId, parts: [{ partNumber, etag }] })` assembles the object, reads its size and content type with `HeadObject`, records the metadata and removes the `uploads` record. It returns `{ key, size, contentType, publicUrl }`.
5. On failure, `abortMultipartUpload(ctx, { key, uploadId })` tells S3 to delete the parts uploaded so far.

The bucket's CORS configuration must expose the `ETag` header (`"ExposeHeaders": ["ETag"]`, see [CORS Configuration](#cors-configuration)). Without it the browser can't read the part ETags and the upload can't be completed.

Expose the steps as actions:

```ts
// convex/files.ts
import { action } from "./_generated/server";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { S3Storage } from "@hasoo/convex-s3";

const storage = new S3Storage(components.s3);

export const createMultipartUpload = action({
  args: { contentType: v.string() },
  handler: (ctx, { contentType }) =>
    storage.createMultipartUpload(ctx, {
      key: `uploads/${crypto.randomUUID()}`,
      contentType,
    }),
});

export const getMultipartPartUrls = action({
  args: { key: v.string(), uploadId: v.string(), partNumbers: v.array(v.number()) },
  handler: (_ctx, args) => storage.getMultipartPartUrls(args),
});

export const completeMultipartUpload = action({
  args: {
    key: v.string(),
    uploadId: v.string(),
    parts: v.array(v.object({ partNumber: v.number(), etag: v.string() })),
  },
  handler: (ctx, args) => storage.completeMultipartUpload(ctx, args),
});

export const abortMultipartUpload = action({
  args: { key: v.string(), uploadId: v.string() },
  handler: (ctx, args) => storage.abortMultipartUpload(ctx, args),
});
```

Then upload from the browser with `uploadMultipart` from `@hasoo/convex-s3/browser`. It has no dependencies and works with any framework. It splits the file into parts (8 MiB by default, never less than 5 MiB), uploads 4 at a time, retries a failed part 3 times, reports progress, and aborts the upload if a part keeps failing or you cancel it:

```ts
import { useAction } from "convex/react";
import { uploadMultipart } from "@hasoo/convex-s3/browser";
import { api } from "../convex/_generated/api";

function useLargeUpload() {
  const create = useAction(api.files.createMultipartUpload);
  const getPartUrls = useAction(api.files.getMultipartPartUrls);
  const complete = useAction(api.files.completeMultipartUpload);
  const abort = useAction(api.files.abortMultipartUpload);

  return (file: File, signal?: AbortSignal) =>
    uploadMultipart(file, {
      create: () => create({ contentType: file.type || "application/octet-stream" }),
      getPartUrls,
      complete,
      abort,
      signal,
      // Optional: partSize (bytes, at least 5 MiB), concurrency (4), retries (3)
      onProgress: ({ fraction }) => console.log(`${Math.round(fraction * 100)}%`),
    });
}
```

`uploadMultipart` resolves with whatever `complete` returns.

### Clean up abandoned multipart uploads

If a tab is closed mid-upload, S3 keeps the uploaded parts, and bills for them, until the upload is aborted. Every upload started with `createMultipartUpload` stays in the component's `uploads` table until it is completed or aborted, so you can abort the old ones on a schedule with `abortStaleUploads`:

```ts
// convex/files.ts
import { internalAction } from "./_generated/server";

export const abortStaleUploads = internalAction({
  args: {},
  handler: (ctx) =>
    // Abort uploads started more than 24 hours ago.
    storage.abortStaleUploads(ctx, { olderThanMs: 24 * 60 * 60 * 1000 }),
});
```

```ts
// convex/crons.ts
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.hourly("abort stale S3 uploads", { minuteUTC: 0 }, internal.files.abortStaleUploads);
export default crons;
```

`listPendingUploads(ctx, { olderThanMs?, limit? })` lists the uploads still in progress. Only uploads started through this component are tracked; an S3 [lifecycle rule](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html) (`AbortIncompleteMultipartUpload`) is a good safety net for everything else.

---

## AWS IAM Policy

Your IAM user or role needs at least the following permissions on your bucket (`s3:GetObject` also covers the `HEAD` request `syncMetadata` makes, and `s3:DeleteObject` covers both `deleteObject` and `deleteObjects`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::your-bucket-name/*"
    }
  ]
}
```

Multipart uploads also need `s3:AbortMultipartUpload` to cancel uploads. Creating, uploading and completing parts is covered by `s3:PutObject`, and `HeadObject` by `s3:GetObject`.

---

## CORS Configuration

To allow browsers to upload directly to your S3 bucket, configure CORS on the bucket:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "PUT", "POST"],
    "AllowedOrigins": ["http://localhost:3000", "https://your-production-domain.com"],
    "ExposeHeaders": ["ETag"]
  }
]
```

`ExposeHeaders: ["ETag"]` lets the browser read each part's `ETag`, which [multipart uploads](#upload-large-files-multipart) need to complete.
`POST` is needed only for [presigned POST uploads](#upload-with-size-and-type-limits-presigned-post).

---

## Local playground

The repo includes an example app that uploads real files to a local S3-compatible server ([RustFS](https://github.com/rustfs/rustfs)) and shows them: image, video, audio, PDF, text and JSON previews, plus public, signed and download links and a Delete button. An "Upload with limits" mode uses `generateUploadPost` (max 1 MB, images only) and shows S3's answer when a file is refused. You don't need an AWS account, and you don't need Docker.

```bash
pnpm install
pnpm dev
```

Then open http://localhost:5173.

`pnpm dev` does three things:

1. **Starts local S3 on port 9000.** If Docker is running, it uses the `rustfs/rustfs` image (`example/docker-compose.yml`). If not, it downloads the official RustFS binary for your OS once (about 120 MB, checked against a pinned SHA-256), stores it in `example/.local-s3/` and runs it directly. Either way it creates the `convex-s3-demo` bucket with CORS and public read access.
2. **Runs a local Convex backend** with `convex dev`. The first time, the CLI asks how to set up the project: choose to run it locally, no account needed. Convex has to run locally here, because a cloud deployment can't reach `localhost:9000`.
3. **Starts the Vite app** in `example/`.

The example imports the component and client straight from `convex/` and `src/`, so changes to the library show up without a build step.

| Command | What it does |
|---|---|
| `pnpm dev` | Local S3 + local Convex + the example app |
| `pnpm s3` | Only start local S3 |
| `pnpm s3 --native` / `pnpm s3 --docker` | Force the native binary or Docker |
| `pnpm s3:stop` | Stop the Docker container (the native server stops with Ctrl+C) |

The RustFS console is at http://localhost:9001 (login `rustfsadmin` / `rustfsadmin`). These are public development credentials. Never use them for anything real.

Prebuilt RustFS binaries exist for Windows x64, macOS on Apple silicon, and Linux x64/arm64. On other systems (for example Intel Macs), start Docker first.

To point the same example at real AWS S3, Cloudflare R2 or another provider, set the `S3_*` variables on the local deployment, for example `npx convex env set S3_BUCKET my-bucket`. Once `S3_BUCKET` is set, the example uses only the environment variables and ignores the local defaults.

---

## Running tests

The tests in `test/` use [Vitest](https://vitest.dev/) and [`convex-test`](https://docs.convex.dev/testing/convex-test). They upload real objects, so start the local S3 server first:

```bash
pnpm s3      # in one terminal (reuses a server that is already running)
pnpm test    # in another
```

They use the bucket `convex-s3-test` (created if missing) under a random key prefix per run, and delete their objects afterwards. To test against another S3-compatible server, set `S3_TEST_ENDPOINT`; it must accept the `rustfsadmin` / `rustfsadmin` login.

CI (`.github/workflows/ci.yml`) runs typecheck, build and the tests on every pull request and on pushes to `main`, with RustFS started in Docker.

---

## Project Structure

```text
convex-S3-component/
├── convex/                 # the component (published)
│   ├── convex.config.ts
│   ├── lib.ts
│   ├── uploads.ts          # in-progress multipart uploads
│   ├── schema.ts
│   └── _generated/
├── src/
│   ├── client.ts           # S3Storage client (published)
│   └── browser.ts          # multipart upload helper, @hasoo/convex-s3/browser (published)
├── test/                   # Vitest + convex-test integration tests
├── example/                # local playground (not published)
│   ├── convex/             # example app's Convex functions
│   ├── src/                # React UI
│   ├── scripts/local-s3.mjs
│   └── docker-compose.yml
├── client.ts
├── convex.json             # points `convex dev` at example/convex
├── package.json
└── tsconfig.build.json
```

The published package builds both the library client entry and the Convex component entrypoints into `dist/`, including `dist/convex/convex.config.js` and `dist/convex/_generated/component.js`.

---

## Dependencies

| Package | Purpose |
|---|---|
| `@aws-sdk/client-s3` | AWS S3 API client |
| `@aws-sdk/s3-request-presigner` | Presigned URL generation |
| `@aws-sdk/s3-presigned-post` | Presigned POST policies |
| `convex` | Convex backend framework |

---

## Publish Checklist

Before publishing, the usual flow is:

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm pack
```

If you want to test the tarball in another project first:

```bash
pnpm run pack:local
```

That gives you a local package archive you can install into a separate Convex app to verify the packaged component entry points before publishing to npm.

### Releasing

Publishing runs in GitHub Actions (`.github/workflows/release.yml`) through npm trusted publishing, so no npm token is needed.

1. On `main`, bump `version` in `package.json` (for example to `0.5.0`), commit and push.
2. On GitHub, create a release with the tag `v0.5.0` (the tag must be `v` + the `package.json` version) on `main`, and publish it.
3. In the Release workflow run, click **Review deployments** and approve `npm-publish`.

The workflow refuses a tag that doesn't match `package.json` or isn't on `main`, and skips publishing if that version is already on npm. Running the workflow by hand from `main` also works.

---

## License

MIT
