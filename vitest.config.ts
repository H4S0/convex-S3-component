import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Integration tests talk to a real S3 server (see test/helpers/s3.ts).
    testTimeout: 30000,
  },
})
