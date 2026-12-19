import { serve } from '@hono/node-server'
import handler from './app.ts'
const port = Number(process.env.PORT || 7342)
serve({ fetch: handler.fetch, port, hostname: '127.0.0.1' }, () =>
  console.log('http://127.0.0.1:' + port),
)
