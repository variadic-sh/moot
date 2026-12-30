import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { first } from '../src/db.ts'
import { operations } from '../client/operations.mjs'
import { app, origin, paper, person, pool, prefix, signup } from './help.ts'

after(() => pool.end())

const modern = '2026-07-28'
type Answer = { result?: any; error?: { code: number; message: string } }
// One message to the server, the way a program from before July 2026 sends it, or one from after.
async function send(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  now = true,
) {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': modern,
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const res = await app.request(origin + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(now
        ? {
            'MCP-Protocol-Version': modern,
            'Mcp-Method': method,
            ...(params.name ? { 'Mcp-Name': String(params.name) } : {}),
          }
        : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: now ? { ...params, _meta } : params }),
  })
  const text = await res.text()
  const said = res.headers.get('content-type')?.startsWith('text/event-stream')
    ? text.match(/^data: (.*)$/m)![1]
    : text
  return { res, ...(JSON.parse(said || '{}') as Answer) }
}
const call = (name: string, args: object = {}, headers: Record<string, string> = {}, now = true) =>
  send('tools/call', { name: 'openken_' + name, arguments: args }, headers, now)

test('programs from before and after July 2026 get the same tools, and all of them only read', async () => {
  const hello = await send(
    'initialize',
    { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    {},
    false,
  )
  assert.equal(hello.result.serverInfo.name, 'openken')
  assert.equal(hello.res.headers.get('mcp-session-id'), null)
  const found = await send('server/discover')
  assert(found.result.supportedVersions.includes(modern))
  assert.equal(found.result.instructions, hello.result.instructions)
  // Nothing on the other side can run a command, and some programs cut the text off here.
  assert(!/npx|openken login/.test(hello.result.instructions))
  assert(hello.result.instructions.length < 2048)

  const [before, after] = [await send('tools/list', {}, {}, false), await send('tools/list')]
  assert.deepEqual(before.result.tools, after.result.tools)
  const shared = operations({ origin, request: async () => ({}) }) as Record<
    string,
    { permission?: string; mine?: boolean }
  >
  const reading = Object.keys(shared).filter((k) => !shared[k].permission && !shared[k].mine)
  assert.deepEqual(
    after.result.tools.map((t: { name: string }) => t.name).sort(),
    reading
      .filter((k) => k !== 'verify')
      .map((k) => 'openken_' + k)
      .sort(),
  )
  for (const tool of after.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true)
    assert.equal(tool.inputSchema.type, 'object')
  }
})

test('the tools answer what the site has', async () => {
  const author = await person('writer'),
    title = prefix + ' lattices',
    { pid, url } = await paper(author, { title, source: '# Lattices\n\nA lattice has a basis.' })
  for (const now of [true, false]) {
    const { result } = await call('papers', { query: title }, {}, now)
    assert.equal(result.structuredContent.papers[0].title, title)
    assert.equal(result.structuredContent.papers[0].url, origin + url)
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
  }
  const read = await call('read', { paper: pid, length: 9 })
  assert.equal([...read.result.structuredContent.text].length, 9)
  const spot = await call('locate', { edition: pid + '/v1', exact: 'has a basis' })
  assert.match(spot.result.structuredContent.matches[0].url, /#range-\d+-\d+$/)

  const missing = await call('read', { paper: '0000000000000000' })
  assert.equal(missing.result.isError, true)
  assert.doesNotMatch(missing.result.content[0].text, /at |Error:/)
  const wrong = await call('read', { paper: 'nope' })
  assert.equal(wrong.result.isError, true)
  for (const name of ['comment', 'vote', 'inbox', 'verify', 'nothing'])
    assert((await call(name)).error, name)
})

test('it belongs to nobody, whoever asks', async () => {
  const http = await signup(prefix + 'mcp')
  // A page elsewhere may ask, and the cookie of someone who is signed in counts for nothing.
  const res = await call('boards', {}, { cookie: http.cookie, origin: 'https://elsewhere.example' })
  assert.equal(res.res.status, 200)
  assert.equal(res.res.headers.get('access-control-allow-origin'), '*')
  assert.equal(res.res.headers.get('set-cookie'), null)
  assert(res.result.structuredContent.boards.length)

  const seen = (accept: string) => app.request(origin + '/mcp', { headers: { accept } })
  assert.equal((await seen('text/html,*/*')).headers.get('location'), '/cli#agents')
  assert.equal((await seen('text/event-stream')).status, 405)
  const long = await call('papers', { query: 'x'.repeat(1100000) })
  assert.equal(long.res.status, 413)
})

test('searches count against whoever sent them', async () => {
  const from = '203.0.113.' + (1 + (Date.now() % 250))
  await call('papers', { query: prefix }, { 'x-real-ip': from })
  await call('papers', { query: prefix }, { 'x-real-ip': from })
  const { used } = (await first(pool, 'SELECT used FROM rates WHERE key=$1', 'search ' + from))!
  assert.equal(used, 2)
})
