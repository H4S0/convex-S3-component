import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexProvider, ConvexReactClient } from 'convex/react'
import { App } from './App'
import './styles.css'

const url = import.meta.env.VITE_CONVEX_URL as string | undefined
if (!url) {
  throw new Error('VITE_CONVEX_URL is not set. Start the example with `pnpm dev` from the repo root.')
}
const convex = new ConvexReactClient(url)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConvexProvider client={convex}>
      <App />
    </ConvexProvider>
  </StrictMode>,
)
