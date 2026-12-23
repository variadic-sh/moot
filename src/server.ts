import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { database } from './db.ts'
import { sweep } from './sweep.ts'

const pool = database()
const app = createApp(pool)
const port = Number(process.env.PORT || 7342)
const hostname = process.env.HOST || '127.0.0.1'

const server = serve({ fetch: app.fetch, port, hostname }, () =>
  console.log(`http://${hostname}:${port}`),
)

const sweeping = () => sweep(pool).catch((e) => console.error('Sweep', e.message))
sweeping()
setInterval(sweeping, 3600000).unref()

const shutdown = () => {
  server.close(() => {
    pool.end().finally(() => process.exit(0))
  })
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
