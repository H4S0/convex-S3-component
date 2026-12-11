import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: __dirname,
  // `convex dev` writes VITE_CONVEX_URL to the repo root's .env.local.
  envDir: '..',
  plugins: [react()],
  server: { port: 5173 },
})
