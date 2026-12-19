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
- Return a stable object URL alongside the signed upload URL
- Works natively as a Convex component
- Built with the official AWS SDK v3

---

## Prerequisites

- A [Convex](https://www.convex.dev/) project
- An AWS account with an S3 bucket
- AWS IAM credentials with `s3:PutObject` and `s3:GetObject` permissions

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

Use this to let a client upload a file directly to S3 while setting cache headers on the object:

```ts
import { useAction } from "convex/react";
import { api } from "../convex/_generated/api";

function UploadButton({ file }: { file: File }) {
  const getUploadUrl = useAction(api.s3.generateUploadUrl);

  async function handleUpload() {
    const key = `uploads/${crypto.randomUUID()}-${file.name}`;
    const { url, publicUrl } = await getUploadUrl({
      key,
      contentType: file.type,
      cacheControl: "public, max-age=31536000, immutable",
    });

    await fetch(url, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type },
    });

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

---

## AWS IAM Policy

Your IAM user or role needs at least the following permissions on your bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::your-bucket-name/*"
    }
  ]
}
```

---

## CORS Configuration

To allow browsers to upload directly to your S3 bucket, configure CORS on the bucket:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "PUT", "POST"],
    "AllowedOrigins": ["http://localhost:3000", "https://your-production-domain.com"],
    "ExposeHeaders": []
  }
]
```

`POST` is needed only for [presigned POST uploads](#upload-with-size-and-type-limits-presigned-post).

---

## Local playground

The repo includes an example app that uploads real files to a local S3-compatible server ([RustFS](https://github.com/rustfs/rustfs)) and shows them: image, video, audio, PDF, text and JSON previews, plus public, signed and download links. An "Upload with limits" mode uses `generateUploadPost` (max 1 MB, images only) and shows S3's answer when a file is refused. You don't need an AWS account, and you don't need Docker.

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

## Project Structure

```text
convex-S3-component/
├── convex/                 # the component (published)
│   ├── convex.config.ts
│   ├── lib.ts
│   ├── schema.ts
│   └── _generated/
├── src/
│   └── client.ts           # S3Storage client (published)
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
