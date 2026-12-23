import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createApp } from '../../src/app.ts'
import { database, nonce, required } from '../../src/db.ts'
import { migrate } from '../../scripts/migrate.ts'
import { publish } from '../../src/paper.ts'
import { review } from '../../src/board.ts'
import { connect, verify } from '../archive.mjs'
import { unzipSync, zipSync } from 'fflate'

const bin = fileURLToPath(new URL('../openken.mjs', import.meta.url))
const exec = promisify(execFile)

test('origins are explicit for account operations, never tool arguments', async () => {
  assert.throws(() => connect({ OPENKEN_URL: 'http://example.com' }))
  assert.throws(() => connect({ OPENKEN_URL: 'https://example.com/api' }))
  await assert.rejects(
    connect({}).request('/api/agent', { privateRead: true }),
    /Set OPENKEN_TOKEN/,
  )
})

test('terminal and MCP clients use the same real editions, scopes, annotation anchors and revisions', async (t) => {
  const connection = process.env.TEST_DATABASE_URL
  assert(connection && connection !== process.env.DATABASE_URL)
  const pool = database(connection)
  t.after(() => pool.end())
  await migrate(pool)
  const app = createApp(pool)
  const http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
  t.after(
    () =>
      new Promise((resolve) => {
        http.close(resolve)
        http.closeAllConnections()
      }),
  )
  await once(http, 'listening')
  const origin = 'http://127.0.0.1:' + http.address().port
  const dir = await mkdtemp(join(tmpdir(), 'openken-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function account(flags) {
    const base = process.env.BETTER_AUTH_URL
    const handle = 'user' + nonce(6)
    const fill = (fields) => {
      const form = new FormData()
      for (const [k, v] of Object.entries(fields)) form.set(k, v)
      return form
    }
    const res = await app.request(base + '/signup', {
      method: 'POST',
      headers: { origin: base },
      body: fill({ email: handle + '@example.com', password: nonce() }),
    })
    assert.equal(res.status, 303)
    const headers = {
      origin: base,
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; '),
    }
    await app.request(base + '/handle', { method: 'POST', headers, body: fill({ handle }) })
    const issue = async (flags) => {
      const form = new FormData()
      for (const k of flags) form.set(k, '1')
      form.set('agent', 'Lab')
      const response = await app.request(base + '/token', { headers, method: 'POST', body: form })
      assert.equal(response.status, 200)
      return (await response.text()).match(/readonly value="([a-f0-9]+)"/)[1]
    }
    const token = await issue(flags)
    const member = await required(pool, 'SELECT id,handle FROM members WHERE handle=$1', handle)
    return { member, issue, token }
  }
  const author = await account(['drafts'])
  const reviewer = await account(['board'])
  const env = (token) => ({ OPENKEN_URL: origin, ...(token ? { OPENKEN_TOKEN: token } : {}) })
  async function cli(token, ...args) {
    const { stdout } = await exec(process.execPath, [bin, ...args, '--json'], { env: env(token) })
    return JSON.parse(stdout)
  }
  async function start(token) {
    const client = new Client({ name: 'openken-test', version: '1.0.0' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, 'mcp'],
        env: env(token),
      }),
    )
    t.after(() => client.close())
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name.slice('openken_'.length))
    const run = (name, args) => client.callTool({ name: 'openken_' + name, arguments: args })
    const call = async (name, args) => {
      const res = await run(name, args)
      if (res.isError) assert.fail(res.content[0].text)
      return res.structuredContent
    }
    return { names, run, call }
  }
  const { mcpServers } = await cli(author.token, 'config')
  assert.deepEqual(mcpServers.openken, {
    command: 'node',
    args: [bin, 'mcp'],
    env: { OPENKEN_URL: origin },
  })
  const readOnly = await start()
  assert(!readOnly.names.includes('draft') && !readOnly.names.includes('note'))
  const writer = await start(author.token)
  assert(
    writer.names.includes('draft') &&
      !writer.names.includes('post') &&
      !writer.names.includes('publish'),
  )
  const board = await start(reviewer.token)
  assert(board.names.includes('note') && !board.names.includes('draft'))
  const manuscript = join(dir, 'paper.md'),
    data = join(dir, 'data.csv')
  const title = 'Example ' + nonce(5)
  await writeFile(manuscript, '# ' + title + '\n\nA 🪐 marker. Another marker.')
  await writeFile(data, 'x,y\n1,2')
  const args = ['draft', manuscript, '--file', data, '--byline', 'A. Example', '--license', 'CC0']
  await assert.rejects(cli(reviewer.token, ...args), /Missing agent permission/)
  const { id } = await cli(author.token, ...args)
  assert.equal((await cli(null, 'papers', '--query', title)).papers.length, 0)
  const row = await required(pool, 'SELECT digest FROM drafts WHERE id=$1', id)
  await publish(pool, author.member, id, row.digest)
  const record = (await readOnly.call('papers', { query: title })).papers[0]
  const { edition, digest } = record
  assert.equal(digest, row.digest)
  const entry = await cli(null, 'read', edition)
  assert(entry.manifest.files.some((f) => f.name === 'files/data.csv'))
  const slice = await readOnly.call('read', { edition, start: 1, length: 5 })
  assert.equal(slice.entry, Array.from(entry.entry).slice(1, 6).join(''))
  const match = await readOnly.call('locate', { edition, exact: 'marker' })
  assert.equal(match.matches.length, 2)
  const note = { edition, digest, exact: 'marker', body: 'Check the second observation.' }
  assert.equal((await board.run('note', note)).isError, true)
  const startAt = match.matches[1].start
  assert.equal(
    Array.from(entry.entry)
      .slice(startAt, startAt + 6)
      .join(''),
    'marker',
  )
  await board.call('note', { ...note, start: startAt })
  assert.equal((await cli(null, 'read', edition)).notes[0].start, startAt)
  const zip = join(dir, 'edition.zip')
  await cli(null, 'download', edition, zip, '--digest', digest)
  await assert.rejects(cli(null, 'download', edition, zip), /EEXIST/)
  const checked = await readOnly.call('verify', { edition, digest })
  assert.equal(checked.files, entry.manifest.files.length)
  const bytes = unzipSync(await readFile(zip))
  bytes['files/data.csv'][0] ^= 1
  assert.throws(() => verify(zipSync(bytes), digest, edition), /verification failed/)
  const post = { title, body: 'What changes at the boundary?', key: nonce() }
  const first = await board.call('post', post)
  assert.equal((await board.call('post', post)).id, first.id)
  await cli(reviewer.token, 'reply', String(first.id), '--body', 'Consider the second case.')
  assert.equal((await readOnly.call('thread', { id: first.id })).comments.length, 1)
  assert.equal((await readOnly.call('revision', { id: first.id, rev: 1 })).body, post.body)
  assert((await readOnly.call('events', { stream: 'board' })).after > 0)
  assert((await readOnly.call('events', { stream: 'archive' })).after > 0)
  assert.equal((await cli(reviewer.token, 'vote', String(record.board_id), '1', '-1')).vote, -1)
  assert.equal((await board.run('vouch', { id: record.board_id, rev: 2, value: 1 })).isError, true)
  await writer.call('draft', { byline: 'A. Example', source: '# Follow-up', license: 'CC0' })
  const editor = await account([])
  await pool.query('UPDATE members SET moderator=true WHERE id=$1', [editor.member.id])
  const reason = 'The second observation is missing.'
  await review(pool, { ...editor.member, moderator: true }, record.board_id, {
    rev: 1,
    result: 'overturned',
    reason,
  })
  for (const args of [
    ['papers', '--query', title],
    ['read', edition],
    ['board', '--query', title],
  ]) {
    const { stdout } = await exec(process.execPath, [bin, ...args], { env: env() })
    assert(stdout.includes('Overturned: ' + reason))
  }
  assert.equal((await readOnly.call('read', { edition })).reason, reason)
  const replacement = await reviewer.issue([])
  assert.equal((await board.run('post', post)).isError, true)
  const notes = await start(replacement, true)
  assert.deepEqual(
    notes.names.filter((n) => !readOnly.names.includes(n)),
    ['note'],
  )
})
