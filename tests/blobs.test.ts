import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp } from '../src/app.ts'
import { bucketEnabled, getBlob, putBlob } from '../src/blobs.ts'
import { database, hash, first } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { store, read } from '../src/paper.ts'

function startMockS3() {
  const objects = new Map<string, Buffer>()
  const headersSeen: Record<string, string | string[] | undefined>[] = []
  const server = createServer((req, res) => {
    const key = req.url ?? '/'
    headersSeen.push({ ...req.headers })
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const expected = req.headers['x-amz-content-sha256']
        assert.equal(expected, hash(body))
        assert.match(String(req.headers.authorization ?? ''), /^AWS4-HMAC-SHA256 Credential=test-key\//)
        objects.set(key, body)
        res.writeHead(200)
        res.end()
      })
      return
    }
    if (req.method === 'GET') {
      assert.match(String(req.headers.authorization ?? ''), /^AWS4-HMAC-SHA256 Credential=test-key\//)
      const found = objects.get(key)
      if (!found) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(found)
      return
    }
    res.writeHead(405)
    res.end()
  })
  return { server, objects, headersSeen }
}

test('S3 bucket adapter signs requests, stores blobs outside Postgres, and falls back to Postgres blobs', async () => {
  const { server, objects } = startMockS3()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo

  const savedEnv = {
    BUCKET_NAME: process.env.BUCKET_NAME,
    BUCKET_ENDPOINT: process.env.BUCKET_ENDPOINT,
    BUCKET_REGION: process.env.BUCKET_REGION,
    BUCKET_URL_STYLE: process.env.BUCKET_URL_STYLE,
    BUCKET_ACCESS_KEY_ID: process.env.BUCKET_ACCESS_KEY_ID,
    BUCKET_SECRET_ACCESS_KEY: process.env.BUCKET_SECRET_ACCESS_KEY,
  }

  const pool = database(process.env.TEST_DATABASE_URL)
  try {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    await migrate(pool)

    // Write one legacy blob directly into Postgres while bucket is disabled.
    delete process.env.BUCKET_NAME
    assert.equal(bucketEnabled(), false)
    const legacyBytes = Buffer.from('legacy-postgres-blob', 'utf8')
    const legacyInfo = await store(pool, 'legacy.txt', legacyBytes, 'extra')

    // Enable the mock S3 bucket and store a new blob.
    process.env.BUCKET_NAME = 'openken-blobs-test'
    process.env.BUCKET_ENDPOINT = `http://127.0.0.1:${port}`
    process.env.BUCKET_REGION = 'auto'
    process.env.BUCKET_URL_STYLE = 'path'
    process.env.BUCKET_ACCESS_KEY_ID = 'test-key'
    process.env.BUCKET_SECRET_ACCESS_KEY = 'test-secret'
    assert.equal(bucketEnabled(), true)

    const s3Bytes = Buffer.from('immutable-archive-payload', 'utf8')
    const s3Info = await store(pool, 'paper.md', s3Bytes, 'source')

    // Stored in S3 bucket, NOT in Postgres blobs table.
    assert.equal(objects.has(`/openken-blobs-test/blobs/${s3Info.sha256}`), true)
    const pgRow = await first(pool, 'SELECT 1 FROM blobs WHERE hash=$1', s3Info.sha256)
    assert.equal(pgRow, undefined)

    // Reading back verifies SHA-256 and returns exact bytes.
    const roundTrip = await read(pool, s3Info)
    assert.deepEqual(roundTrip, s3Bytes)

    // Missing S3 key falls back cleanly to pre-existing Postgres blobs.
    const fallback = await read(pool, legacyInfo)
    assert.deepEqual(fallback, legacyBytes)

    // Direct putBlob / getBlob handles missing objects as null.
    assert.equal(await getBlob('0'.repeat(64)), null)
    const direct = Buffer.from('direct-check', 'utf8')
    await putBlob(hash(direct), direct)
    assert.deepEqual(await getBlob(hash(direct)), direct)

    // /healthz verifies live Postgres 19 connectivity.
    const app = createApp(pool)
    const health = await app.request('http://127.0.0.1/healthz')
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true })
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await pool.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
