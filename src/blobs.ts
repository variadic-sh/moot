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
  return bucketConfig() !== null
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
  method: 'GET' | 'PUT',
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
  const canonicalRequest = [
    method,
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    contentHash,
  ].join('\n')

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

export async function putBlob(sha256: string, data: Uint8Array): Promise<void> {
  const cfg = bucketConfig()
  if (!cfg) throw new Error('Object storage bucket is not configured.')
  const res = await signedRequest(cfg, 'PUT', `blobs/${sha256}`, data, sha256)
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Bucket PUT blobs/${sha256} failed (${res.status}): ${detail.slice(0, 200)}`)
  }
}

export async function getBlob(sha256: string): Promise<Buffer | null> {
  const cfg = bucketConfig()
  if (!cfg) return null
  const res = await signedRequest(cfg, 'GET', `blobs/${sha256}`)
  if (res.status === 404) return null
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Bucket GET blobs/${sha256} failed (${res.status}): ${detail.slice(0, 200)}`)
  }
  return Buffer.from(await res.arrayBuffer())
}
