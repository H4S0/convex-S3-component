import { defineApp } from 'convex/server'
// The example uses the component straight from this repo's source, so edits to
// ../../convex are picked up by `convex dev` without a build step. In your own
// app this would be: import s3 from '@hasoo/convex-s3/convex.config.js'
import s3 from '../../convex/convex.config'

const app = defineApp()
app.use(s3)

export default app
