import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createApp } from '../src/app.ts'
import { backup, restore } from '../src/backup.ts'
import { bucketEnabled, deleteFiles, getBlob, putBlob } from '../src/blobs.ts'
import { database, hash, first, nonce, tx } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { store, upload, read, draft, publish, zipped, edition } from '../src/paper.ts'
import worker from '../edge/worker.ts'
import { edge } from '../src/blobs.ts'
import { verify } from '../client/archive.mjs'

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

    const { id } = (await first(pool, "INSERT INTO members(handle) VALUES('keeper') RETURNING id"))!
    const user = { id, handle: 'keeper', name: 'Person', reputation: 0, moderator: false }
    const keep = async (name: string, data: Buffer, role: string) => {
      const file = upload(name, data, role)
      await tx(pool, (db) => store(db, user, [file], async () => {}))
      return file.info
    }

    // Write one legacy blob directly into Postgres while bucket is disabled.
    delete process.env.BUCKET_NAME
    assert.equal(bucketEnabled(), false)
    const legacyBytes = Buffer.from('legacy-postgres-blob', 'utf8')
    const legacyInfo = await keep('legacy.txt', legacyBytes, 'extra')

    // Enable the mock S3 bucket and store a new blob.
    process.env.BUCKET_NAME = 'moot-blobs-test'
    process.env.BUCKET_ENDPOINT = `http://127.0.0.1:${port}`
    process.env.BUCKET_REGION = 'auto'
    process.env.BUCKET_URL_STYLE = 'path'
    process.env.BUCKET_ACCESS_KEY_ID = 'test-key'
    process.env.BUCKET_SECRET_ACCESS_KEY = 'test-secret'
    assert.equal(bucketEnabled(), true)

    const s3Bytes = Buffer.from('immutable-archive-payload', 'utf8')
    const s3Info = await keep('paper.md', s3Bytes, 'source')

    // Stored in S3 bucket, NOT in Postgres blobs table.
    assert.equal(objects.has(`/moot-blobs-test/blobs/${s3Info.sha256}`), true)
    const pgRow = await first(pool, 'SELECT 1 FROM blobs WHERE hash=$1', s3Info.sha256)
    assert.equal(pgRow, undefined)

    // An upload past a limit leaves nothing there.
    const m = JSON.stringify({ files: [{ sha256: 'f'.repeat(64), bytes: 100 * 2 ** 20 }] }),
      over = new FormData()
    await pool.query("INSERT INTO drafts(id,owner,manifest,digest) VALUES('full',$1,$2,$3)", [
      id,
      m,
      hash(m),
    ])
    over.set('source', 'One more')
    over.set('files', new File(['data'], 'data.csv'))
    const before = objects.size
    await assert.rejects(draft(pool, user, over), /drafts would come to more than 100 MB/)
    assert.equal(objects.size, before)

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
    assert.deepEqual(await health.json(), { ok: true, backup: null })
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await pool.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('the edge keeps files, hands them to readers itself, and takes only what the server signed', async () => {
  const files = new Map<string, Buffer>(),
    mail: Record<string, unknown>[] = []
  let puts = 0
  const env = {
    KEY: 'shared-key',
    SITE: 'https://moot.phd',
    MAIL: { send: async (m: Record<string, unknown>) => ({ messageId: String(mail.push(m)) }) },
    FILES: {
      head: async (key: string) => (files.has(key) ? { size: files.get(key)!.length } : null),
      async get(key: string, { range }: { range?: Headers }) {
        const data = files.get(key)
        if (!data) return null
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range?.get('range') ?? '') ?? []
        const part = from ? { offset: +from, length: +to - +from + 1 } : undefined
        const body = part ? data.subarray(part.offset, part.offset + part.length) : data
        return {
          body: new Blob([new Uint8Array(body)]).stream(),
          size: data.length,
          httpEtag: '"x"',
          range: part,
        }
      },
      async put(key: string, body: ReadableStream | null, options?: { sha256: string }) {
        const data = await buffer(Readable.fromWeb(body as never))
        if (options && hash(data) !== options.sha256) throw Error('hash mismatch')
        puts++
        if (!files.has(key)) files.set(key, data)
      },
      async delete(key: string) {
        files.delete(key)
      },
    },
  }
  const server = createServer(async (req, res) => {
    const body = ['PUT', 'POST'].includes(req.method!) ? await buffer(req) : undefined
    const headers = req.headers as Record<string, string>
    const request = new Request('http://' + req.headers.host + req.url, {
      method: req.method,
      headers,
      body,
    })
    const answer = await worker.fetch(request, env).catch(() => new Response(null, { status: 500 }))
    res.writeHead(answer.status, Object.fromEntries(answer.headers))
    res.end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  process.env.EDGE_URL = base
  process.env.EDGE_KEY = env.KEY
  const pool = database(process.env.TEST_DATABASE_URL)
  try {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    await migrate(pool)
    const app = createApp(pool)
    const { id } = (await first(pool, "INSERT INTO members(handle) VALUES('edge') RETURNING id"))!
    const user = { id, handle: 'edge', name: 'Person', reputation: 0, moderator: false }
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      data = new FormData()
    for (const [k, v] of Object.entries({
      source: '# Edge\n\n![Dot](dot.svg)',
      byline: 'A',
      boards: 'Physics',
    }))
      data.set(k, v)
    data.set('files', new File([svg], 'dot.svg'))
    const draftId = await draft(pool, user, data)
    const { digest } = (await first(pool, 'SELECT digest FROM drafts WHERE id=$1', draftId))!
    const page = await publish(pool, user, draftId, digest)
    assert.equal((await first(pool, 'SELECT count(*)::int n FROM blobs'))!.n, 0)

    const sent = await app.request('http://127.0.0.1' + page + '/files/3')
    assert.equal(sent.status, 302)
    const file = await fetch(sent.headers.get('location')!)
    assert.match(file.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''dot.svg$/)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), svg)
    const image = await app.request('http://127.0.0.1' + page + '/files/3/image')
    const picture = await fetch(image.headers.get('location')!, { headers: { range: 'bytes=0-3' } })
    assert.equal(picture.status, 206)
    assert.equal(picture.headers.get('content-type'), 'image/svg+xml')
    assert.equal(picture.headers.get('content-range'), `bytes 0-3/${svg.length}`)
    assert.match(picture.headers.get('content-security-policy')!, /default-src 'none'.*sandbox/)
    assert.equal(await picture.text(), '<svg')

    const before = puts
    for (const _ of [1, 2]) {
      const zip = await app.request('http://127.0.0.1' + page + '/archive.zip')
      const got = await fetch(zip.headers.get('location')!)
      assert(verify(new Uint8Array(await got.arrayBuffer()), digest))
    }
    assert.equal(puts, before + 1)
    assert.equal(await zipped(pool, await edition(pool, page.split('/')[2], 1)), null)

    const key = '/blobs/' + hash(svg),
      good = edge('GET', key)!
    for (const bad of [
      good.replace(/.$/, (c) => (c === '0' ? '1' : '0')),
      good.replace('until=', 'until=9'),
      good.replace(hash(svg), 'f'.repeat(64)),
      base + key,
    ])
      assert.equal((await fetch(bad)).status, 403)
    assert.equal((await fetch(good, { method: 'PUT', body: 'x' })).status, 403)
    assert.equal((await fetch(edge('PUT', key)!, { method: 'PUT', body: 'other' })).status, 500)
    assert.deepEqual(files.get(key.slice(1)), svg)

    // Erasing a file leaves a copy in the trash, which no address reaches. A dump cannot be erased.
    await deleteFiles([key.slice(1)])
    assert.equal((await fetch(good)).status, 404)
    assert.deepEqual(files.get('trash' + key), svg)
    assert.equal((await fetch(edge('GET', '/trash' + key)!)).status, 404)
    // Papers from elsewhere are left out, because their sources still have them.
    await pool.query(
      "INSERT INTO records(paper,title,authors,abstract,created) VALUES('2601.00000','T','{}','',now())",
    )
    await pool.query("INSERT INTO harvests VALUES('arXiv','2026-01-01','2026-02-01')")
    const name = (await backup(pool, process.env.TEST_DATABASE_URL))!
    assert.match(name, /^dumps\/openken-\d{4}-\d\d-\d\d\.dump$/)
    assert.equal(await backup(pool, process.env.TEST_DATABASE_URL), null)
    // A sweep would go on loading papers from there.
    await pool.query("DELETE FROM harvests WHERE source='arXiv'")
    assert.equal((await fetch(edge('DELETE', '/' + name)!, { method: 'DELETE' })).status, 403)
    assert.equal((await (await app.request('http://127.0.0.1/healthz')).json()).backup, 0)

    // What comes back is what went in, guards and all.
    const spare = 'restored_' + nonce(4)
    await pool.query('CREATE DATABASE ' + spare)
    const url = process.env.TEST_DATABASE_URL!.replace(/\/\w+(?=\?|$)/, '/' + spare)
    const copy = database(url)
    try {
      const day = name.slice(14, 24)
      await assert.rejects(restore(copy, '2020-01-01', url), /no backup/)
      await restore(copy, day, url)
      const kept = 'SELECT paper,number,digest,manifest,search::text FROM editions'
      assert.deepEqual(await first(copy, kept), await first(pool, kept))
      assert.deepEqual(
        await first(
          copy,
          'SELECT (SELECT count(*)::int FROM records) AS records,since=through AS anew FROM harvests',
        ),
        {
          records: 0,
          anew: true,
        },
      )
      await assert.rejects(copy.query("UPDATE editions SET body=''"), /immutable/)
      await migrate(copy)
      await assert.rejects(restore(copy, day, url), /not empty/)
    } finally {
      await copy.end()
      await pool.query('DROP DATABASE ' + spare)
    }

    const message = JSON.stringify({ to: 'reader@example.com', subject: 'Hi', text: 'Hi', html: 'Hi' })
    const post = (body: string) =>
      fetch(edge('POST', '/mail', { sha256: hash(message) })!, { method: 'POST', body })
    assert.equal((await post(message)).status, 200)
    assert.equal((await post(message.replace('reader', 'other'))).status, 403)
    assert.deepEqual(mail, [
      { ...JSON.parse(message), from: { email: 'sign-in@moot.phd', name: 'Moot' } },
    ])
  } finally {
    delete process.env.EDGE_URL
    delete process.env.EDGE_KEY
    await pool.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
