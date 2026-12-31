import { createHash } from 'node:crypto'
import { unzipSync } from 'fflate/browser'
import { saved } from './account.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const maxZip = 96 * 1024 * 1024

export function verify(bytes, digest, edition = undefined) {
  let expanded = 0
  const seen = new Set()
  const entries = unzipSync(bytes, {
    filter({ name, originalSize }) {
      expanded += originalSize
      if (seen.has(name) || expanded > maxZip || seen.size >= 120)
        throw Error('Invalid archive size or duplicate entry.')
      seen.add(name)
      return true
    },
  })
  const manifest = entries['manifest.json']
  if (!manifest || sha(manifest) !== digest) throw Error('Unexpected edition digest.')
  const { paper, version, files } = JSON.parse(new TextDecoder().decode(manifest))
  const ref = paper + '/v' + version
  if (edition && edition !== ref) throw Error('Wrong edition.')
  seen.delete('manifest.json')
  for (const f of files) {
    if (
      !seen.delete(f.name) ||
      entries[f.name].length !== f.bytes ||
      sha(entries[f.name]) !== f.sha256
    ) {
      throw Error('File verification failed.')
    }
  }
  if (seen.size) throw Error('Unlisted file.')
  return { edition: ref, files: files.length, digest }
}

// Asks a site for one thing, as whoever a token belongs to. The site itself answers its own tools this way, without fetch.
export function asker(origin, token, { ask = fetch, unsigned, expired = () => false }) {
  return async function request(path, { query, body, key, privateRead, zip, open, token: given } = {}) {
    const target = new URL(path, origin)
    if (target.origin !== origin) throw Error('Unexpected origin.')
    for (const [k, v] of Object.entries(query ?? {}))
      if (v !== undefined) target.searchParams.set(k, String(v))
    const headers = new Headers()
    const sent = given ?? token()
    if ((body && !open) || privateRead) {
      if (!sent) throw Error(unsigned)
      headers.set('Authorization', 'Bearer ' + sent)
    }
    if (key) headers.set('Idempotency-Key', key)
    if (body && !(body instanceof FormData)) {
      headers.set('Content-Type', 'application/json')
      body = JSON.stringify(body)
    }
    const res = await ask(target, {
      method: body ? 'POST' : 'GET',
      headers,
      body,
      // Files come from where they are kept. The token stays behind: fetch drops it on the way.
      redirect: body ? 'error' : 'follow',
      signal: AbortSignal.timeout(60000),
    })
    if (!res.ok) {
      const detail = await res.json().catch(() => null)
      const error = Error(
        res.status === 401 && expired()
          ? 'This sign-in has expired or was revoked. Run moot login again.'
          : (detail?.error ?? 'Moot answered with HTTP ' + res.status + '.'),
      )
      error.status = res.status
      const wait = Number(res.headers.get('retry-after'))
      if (wait) error.retry_after = wait
      throw error
    }
    if (zip) {
      const chunks = []
      let length = 0
      for await (const chunk of res.body) {
        length += chunk.length
        if (length > maxZip) throw Error('Archive exceeds client size limit.')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }
    const data = await res.json()
    if (typeof data.url === 'string' && /^\/(?!\/)/.test(data.url)) data.url = origin + data.url
    return data
  }
}

export function connect(env = process.env) {
  const url = new URL(env.MOOT_URL || 'https://moot.phd')
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    url.href !== url.origin + '/' ||
    !(url.protocol === 'https:' || (local && url.protocol === 'http:'))
  ) {
    throw Error('MOOT_URL must be an HTTPS origin or a local HTTP origin.')
  }
  const origin = url.origin
  // MOOT_TOKEN wins over the one moot login saved.
  const token = () => env.MOOT_TOKEN || saved(origin, env)?.token
  const request = asker(origin, token, {
    unsigned: 'Run moot login first, or set MOOT_TOKEN.',
    expired: () => !env.MOOT_TOKEN && !!token(),
  })
  return { origin, request, token }
}
