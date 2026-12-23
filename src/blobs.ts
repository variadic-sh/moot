import { createHash, createHmac } from 'node:crypto'

export interface BucketConfig {
  bucket: string
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  urlStyle: 'path' | 'virtual'
}

export function bucketConfig(): BucketConfig | null {
  const bucket = process.env.BUCKET_NAME?.trim()
  const endpoint = process.env.BUCKET_ENDPOINT?.trim()
  const accessKeyId = process.env.BUCKET_ACCESS_KEY_ID?.trim()
  const secretAccessKey = process.env.BUCKET_SECRET_ACCESS_KEY?.trim()
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) return null
  return {
    bucket,
    endpoint: endpoint.replace(/\/+$/, ''),
    region: process.env.BUCKET_REGION?.trim() || 'auto',
    accessKeyId,
    secretAccessKey,
    urlStyle: process.env.BUCKET_URL_STYLE === 'virtual' ? 'virtual' : 'path',
  }
}

export function bucketEnabled(): boolean {
  return bucketConfig() !== null || edge('GET', '/') !== null
}

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()

function encodePath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function objectUrl(cfg: BucketConfig, key: string): URL {
  const base = new URL(cfg.endpoint)
  const cleanKey = key.replace(/^\/+/, '')
  const basePath = base.pathname.replace(/\/+$/, '')
  if (cfg.urlStyle === 'virtual') {
    base.hostname = `${cfg.bucket}.${base.hostname}`
    base.pathname = encodePath(`${basePath}/${cleanKey}`)
  } else {
    base.pathname = encodePath(`${basePath}/${cfg.bucket}/${cleanKey}`)
  }
  return base
}

async function signedRequest(
  cfg: BucketConfig,
  method: 'GET' | 'PUT' | 'DELETE',
  key: string,
  body?: Uint8Array,
  payloadHash?: string,
): Promise<Response> {
  const url = objectUrl(cfg, key)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const contentHash = payloadHash ?? (body ? sha256Hex(body) : sha256Hex(''))
  const host = url.host

  const headerPairs: [string, string][] = [
    ['host', host],
    ['x-amz-content-sha256', contentHash],
    ['x-amz-date', amzDate],
  ]
  if (method === 'PUT') headerPairs.push(['content-type', 'application/octet-stream'])
  headerPairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const canonicalHeaders = headerPairs.map(([k, v]) => `${k}:${v}\n`).join('')
  const signedHeaders = headerPairs.map(([k]) => k).join(';')
  const canonicalRequest = [method, url.pathname, '', canonicalHeaders, signedHeaders, contentHash].join(
    '\n',
  )

  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${cfg.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, cfg.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = hmac(kSigning, stringToSign).toString('hex')

  const headers: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-content-sha256': contentHash,
    'x-amz-date': amzDate,
  }
  if (method === 'PUT') headers['content-type'] = 'application/octet-stream'

  return fetch(url, {
    method,
    headers,
    body: body ? Buffer.from(body) : undefined,
  })
}

// The Worker in edge/ keeps files on Cloudflare and hands them straight to readers. It takes no request
// that this key has not signed, and an address it signs stops working after a while.
export function edge(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  args: Record<string, string> = {},
) {
  const base = process.env.EDGE_URL,
    key = process.env.EDGE_KEY
  if (!base || !key) return null
  // The same address all day, so that a browser keeps the images it has.
  const until = String((Math.floor(Date.now() / 86400000) + 2) * 86400)
  const query = '?' + new URLSearchParams({ ...args, until })
  return base + path + query + '&sig=' + hmac(key, method + ' ' + path + query).toString('hex')
}
async function sent(url: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60000) })
  if (!res.ok && res.status !== 404) throw new Error(`Edge ${url.split('?')[0]} failed (${res.status})`)
  return res
}
// A key is blobs/ or zips/ and a fingerprint, or dumps/ and a name.
export async function putFile(key: string, data: Uint8Array): Promise<void> {
  const near = edge('PUT', '/' + key, key.startsWith('blobs/') ? {} : { sha256: sha256Hex(data) }),
    cfg = bucketConfig()
  if (!near && !cfg) throw new Error('Object storage is not configured.')
  // With both set, every file is in two companies' hands before it counts as saved.
  await Promise.all([
    near && sent(near, { method: 'PUT', body: Buffer.from(data) }),
    cfg && putInBucket(cfg, key, data),
  ])
}
export const putBlob = (sha256: string, data: Uint8Array) => putFile('blobs/' + sha256, data)
async function putInBucket(cfg: BucketConfig, key: string, data: Uint8Array) {
  const res = await signedRequest(cfg, 'PUT', key, data)
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Bucket PUT ${key} failed (${res.status}): ${detail.slice(0, 200)}`)
  }
}

// For what a moderator took down, files of drafts that nothing else uses, and old dumps.
export async function deleteFiles(keys: string[]) {
  const cfg = bucketConfig()
  for (const key of keys) {
    // The edge keeps every dump until its time is up, whoever asks.
    const near = key.startsWith('dumps/') ? null : edge('DELETE', '/' + key)
    if (near) await sent(near, { method: 'DELETE' })
    if (!cfg || key.startsWith('zips/')) continue
    const res = await signedRequest(cfg, 'DELETE', key)
    if (!res.ok && res.status !== 404) throw new Error(`Bucket DELETE ${key} failed (${res.status})`)
  }
}
export async function getFile(key: string): Promise<Buffer | null> {
  const near = edge('GET', '/' + key)
  const found = near ? await sent(near).catch(() => null) : null
  if (found?.ok) return Buffer.from(await found.arrayBuffer())
  const cfg = bucketConfig()
  if (!cfg) return null
  const res = await signedRequest(cfg, 'GET', key)
  if (res.status === 404) return null
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Bucket GET ${key} failed (${res.status}): ${detail.slice(0, 200)}`)
  }
  return Buffer.from(await res.arrayBuffer())
}
export const getBlob = (sha256: string) => getFile('blobs/' + sha256)
