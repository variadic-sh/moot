import { serve } from '@hono/node-server'
import { createApp, masked } from './app.ts'
import { database, nonce } from './db.ts'
import { notify } from './notices.ts'
import { sweep } from './sweep.ts'

const pool = database()
const app = createApp(pool)
const port = Number(process.env.PORT || 7342)
const hostname = process.env.HOST || '127.0.0.1'

// One line for each request, with nothing in it about who made it. An error carries the same ID, and so does the answer.
async function logged(request: Request, env: object) {
  const start = performance.now(),
    id = nonce(6)
  const response = await app.fetch(request, { ...env, id })
  const { pathname: path } = new URL(request.url)
  if (path !== '/healthz' && !path.startsWith('/static/'))
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        id,
        method: request.method,
        path: masked(path),
        status: response.status,
        ms: Math.round(performance.now() - start),
      }),
    )
  response.headers.set('X-Request-Id', id)
  return response
}
const server = serve({ fetch: logged, port, hostname }, () => console.log(`http://${hostname}:${port}`))

const sweeping = () => sweep(pool).catch((e) => console.error('Sweep', e.message))
sweeping()
setInterval(sweeping, 3600000).unref()
setInterval(() => notify(pool).catch((e) => console.error('Notify', e.message)), 300000).unref()

const shutdown = () => {
  // A load of papers can take hours, and goes on from where it was the next time.
  setTimeout(() => process.exit(0), 5000).unref()
  server.close(() => {
    pool.end().finally(() => process.exit(0))
  })
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
