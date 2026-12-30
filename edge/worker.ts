// Holds OpenKen's files in R2 and sends its mail. The server signs every request with a key
// the two share, so no Cloudflare token leaves Cloudflare. A file is stored under its own fingerprint
// and never replaced. Deleting one puts it in the trash, which nobody can reach or empty from here, for 30 days.
// A copy of the database cannot be deleted at all.
interface Bucket {
  head(key: string): Promise<{ size: number } | null>
  get(
    key: string,
    options: { range?: Headers; onlyIf?: Headers },
  ): Promise<{
    body?: ReadableStream
    size: number
    httpEtag: string
    range?: { offset?: number; length?: number; suffix?: number }
  } | null>
  put(
    key: string,
    body: ReadableStream | null,
    options?: { sha256: string; onlyIf: Headers },
  ): Promise<unknown>
  delete(key: string): Promise<void>
}
interface Env {
  FILES: Bucket
  MAIL: { send(mail: Record<string, unknown>): Promise<{ messageId: string }> }
  KEY: string
  SITE: string
}
const text = new TextEncoder()
const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

// The signature covers the method and the whole address, which names the file or the message's hash.
async function signed(request: Request, url: URL, env: Env) {
  const given = url.searchParams.get('sig') ?? ''
  url.searchParams.delete('sig')
  if (
    !env.KEY ||
    !/^[a-f0-9]{64}$/.test(given) ||
    !(Number(url.searchParams.get('until')) > Date.now() / 1000)
  )
    return false
  const key = await crypto.subtle.importKey(
    'raw',
    text.encode(env.KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  const sig = Uint8Array.from(given.match(/../g)!, (pair) => parseInt(pair, 16))
  const method = request.method === 'HEAD' ? 'GET' : request.method
  return crypto.subtle.verify('HMAC', key, sig, text.encode(method + ' ' + url.pathname + url.search))
}

async function file(request: Request, url: URL, key: string, env: Env) {
  if (request.method === 'DELETE') {
    if (key.startsWith('dumps/')) return new Response('Forbidden', { status: 403 })
    const found = await env.FILES.get(key, {})
    if (found?.body && key.startsWith('blobs/')) await env.FILES.put('trash/' + key, found.body)
    await env.FILES.delete(key)
    return new Response(null, { status: 204 })
  }
  if (request.method === 'PUT') {
    const sha256 = url.searchParams.get('sha256') ?? key.slice('blobs/'.length)
    // R2 checks the hash itself, and leaves a file that is already there alone.
    await env.FILES.put(key, request.body, {
      sha256,
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    })
    return new Response(null, { status: 201 })
  }
  if (request.method === 'HEAD') {
    const found = await env.FILES.head(key)
    return new Response(null, {
      status: found ? 200 : 404,
      headers: found ? { 'Content-Length': String(found.size) } : {},
    })
  }
  const found = await env.FILES.get(key, { range: request.headers, onlyIf: request.headers })
  if (!found) return new Response('Not found', { status: 404 })
  const name = url.searchParams.get('name')
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': env.SITE,
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
    'Cache-Control': 'private, max-age=86400, immutable',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    'Content-Type': url.searchParams.get('type') ?? 'application/octet-stream',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    ETag: found.httpEtag,
    'X-Content-Type-Options': 'nosniff',
  })
  if (name)
    headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name))
  if (!found.body) return new Response(null, { status: 304, headers })
  const { range, size } = found
  headers.set('Content-Length', String(size))
  if (!request.headers.has('range') || !range) return new Response(found.body, { headers })
  const start = range.suffix === undefined ? (range.offset ?? 0) : Math.max(0, size - range.suffix)
  const end = range.suffix === undefined && range.length !== undefined ? start + range.length : size
  headers.set('Content-Range', `bytes ${start}-${end - 1}/${size}`)
  headers.set('Content-Length', String(end - start))
  return new Response(found.body, { status: 206, headers })
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url),
      { pathname } = url
    if (request.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': env.SITE,
          'Access-Control-Allow-Headers': 'Range',
          'Access-Control-Max-Age': '86400',
        },
      })
    if (!(await signed(request, url, env))) return new Response('Forbidden', { status: 403 })
    if (/^\/(?:blobs\/[a-f0-9]{64}|zips\/[a-f0-9]{64}|dumps\/[\w.-]{1,80})$/.test(pathname))
      return file(request, url, pathname.slice(1), env)
    if (pathname === '/mail' && request.method === 'POST') {
      const body = await request.arrayBuffer()
      if (hex(await crypto.subtle.digest('SHA-256', body)) !== url.searchParams.get('sha256'))
        return new Response('Forbidden', { status: 403 })
      const { from, ...mail } = JSON.parse(new TextDecoder().decode(body))
      const sender = from === 'notifications' ? from : 'sign-in'
      const { messageId } = await env.MAIL.send({
        ...mail,
        from: { email: `${sender}@${new URL(env.SITE).host}`, name: 'OpenKen' },
      })
      return Response.json({ id: messageId })
    }
    return new Response('Not found', { status: 404 })
  },
}
