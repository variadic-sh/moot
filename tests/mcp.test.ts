import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { first } from '../src/db.ts'
import { operations } from '../client/operations.mjs'
import { introduction } from '../client/skill.mjs'
import { app, connect, origin, paper, person, pool, prefix, signup } from './help.ts'

after(() => pool.end())

const modern = '2026-07-28'
type Answer = { id?: unknown; result?: any; error?: { code: number; message: string } }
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
  send('tools/call', { name: 'moot_' + name, arguments: args }, headers, now)

test('programs from before and after July 2026 get the same tools, and know which of them only read', async () => {
  const hello = await send(
    'initialize',
    { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    {},
    false,
  )
  assert.equal(hello.result.serverInfo.name, 'moot')
  assert.equal(hello.res.headers.get('mcp-session-id'), null)
  const icons = hello.result.serverInfo.icons as { src: string; mimeType: string }[]
  assert.deepEqual(
    icons.map((icon) => icon.mimeType),
    ['image/svg+xml', 'image/png'],
  )
  for (const { src, mimeType } of icons) {
    const res = await app.request(src)
    assert.deepEqual([res.status, res.headers.get('content-type')], [200, mimeType])
    assert.match(res.headers.get('cache-control')!, /immutable/)
  }
  const found = await send('server/discover')
  assert(found.result.supportedVersions.includes(modern))
  assert.equal(found.result.instructions, hello.result.instructions)
  const guide = await (await app.request(origin + '/skill.md')).text()
  assert(hello.result.instructions.startsWith(introduction(guide)))
  assert(hello.result.instructions.includes(origin + '/skill.md'))
  assert(guide.length > hello.result.instructions.length)
  // Nothing on the other side can run a command, and some programs cut the text off here.
  assert(!/npx|moot login/.test(hello.result.instructions))
  assert(hello.result.instructions.length < 2048)

  const [before, after] = [await send('tools/list', {}, {}, false), await send('tools/list')]
  assert.deepEqual(before.result.tools, after.result.tools)
  const shared = operations({ origin, request: async () => ({}) }) as Record<
    string,
    { permission?: string; mine?: boolean; reads?: boolean }
  >
  const listed = after.result.tools as {
    name: string
    title: string
    annotations: { readOnlyHint: boolean }
    inputSchema: { type: string }
    _meta: { securitySchemes: object[] }
  }[]
  // What checks files against their digest proves nothing on the server that keeps both.
  assert.deepEqual(
    listed.map((t) => t.name).sort(),
    Object.keys(shared)
      .filter((k) => k !== 'verify')
      .map((k) => 'moot_' + k)
      .sort(),
  )
  for (const tool of listed) {
    const { permission, mine, reads } = shared[tool.name.replace('moot_', '')]
    assert.equal(tool.annotations.readOnlyHint, reads ?? !permission, tool.name)
    assert.equal(tool.inputSchema.type, 'object')
    assert(tool.title && !/moot/i.test(tool.title), tool.name)
    // ChatGPT asks for what all of these name, so naming drafts or publishing here would ask everyone for them.
    assert.deepEqual(tool._meta.securitySchemes, [
      permission || mine ? { type: 'oauth2', scopes: ['comment', 'vote'] } : { type: 'noauth' },
    ])
  }
})

test('the tools answer what the site has', async () => {
  const author = await person('writer'),
    title = prefix + ' lattices',
    { pid, url } = await paper(author, { title, source: '# Lattices\n\nA lattice has a basis.' })
  for (const now of [true, false]) {
    const { result } = await call('search', { query: title }, {}, now)
    assert.equal(result.structuredContent.papers[0].title, title)
    assert.equal(result.structuredContent.papers[0].url, origin + url)
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
  }
  const read = await call('read', { paper: pid, length: 9 })
  assert.equal([...read.result.structuredContent.text].length, 9)
  const spot = await call('locate', { paper: pid, exact: 'has a basis' })
  assert.match(spot.result.structuredContent.matches[0].url, /#range-\d+-\d+$/)

  const missing = await call('read', { paper: '0000000000000000' })
  assert.equal(missing.result.isError, true)
  assert.doesNotMatch(missing.result.content[0].text, /at |Error:/)
  const wrong = await call('read', { paper: 'nope' })
  assert.equal(wrong.result.isError, true)
  for (const name of ['verify', 'nothing']) assert((await call(name)).error, name)
})

test('a tool that needs an account says where to sign in, and one that reads never does', async () => {
  const guide = origin + '/.well-known/oauth-protected-resource/mcp'
  const refused = async (name: string, status: number, scope: string, headers = {}) => {
    for (const now of [true, false]) {
      const { res, id, result } = await call(name, {}, headers, now)
      assert.equal(res.status, status, name)
      const how = res.headers.get('www-authenticate')!
      assert(
        how.startsWith(`Bearer error="${status === 401 ? 'invalid_token' : 'insufficient_scope'}", `),
      )
      assert(how.includes(`resource_metadata="${guide}", scope="${scope}"`), how)
      assert.equal(res.headers.get('access-control-expose-headers'), 'WWW-Authenticate')
      assert.deepEqual([id, result.isError, result._meta], [1, true, { 'mcp/www_authenticate': [how] }])
    }
  }
  await refused('upvote', 401, 'comment vote')
  await refused('inbox', 401, 'comment vote')
  await refused('publish', 401, 'comment vote publish')
  // A token that stopped working is no way to read as nobody, or the person would never hear of it.
  for (const token of ['moot_' + 'a'.repeat(42), 'nonsense'])
    await refused('papers', 401, 'comment vote', { authorization: 'Bearer ' + token })

  const http = await signup(prefix + 'held'),
    { token } = await connect(http, 'vote'),
    headers = { authorization: 'Bearer ' + token }
  await refused('comment', 403, 'comment vote', headers)
  await refused('draft', 403, 'vote draft', headers)
  assert.equal((await call('papers', {}, headers)).res.status, 200)
  assert(!(await call('inbox', {}, headers)).result.isError)

  // Programs from before July 2026 may send several messages at once.
  const several = await app.request(origin + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(
      ['papers', 'comment'].map((name, id) => ({
        ...{ jsonrpc: '2.0', id, method: 'tools/call' },
        params: { name: 'moot_' + name, arguments: {} },
      })),
    ),
  })
  assert.equal(several.status, 401)
})

test('someone who signed in writes under their name, as the app they allowed', async () => {
  const { pid, entry } = await paper(await person('host')),
    name = prefix + 'guest',
    http = await signup(name),
    { token } = await connect(http, 'comment', 'vote'),
    headers = { authorization: 'Bearer ' + token }
  for (const now of [true, false]) {
    const body = 'Holds in two dimensions, too. ' + now
    const { result } = await call('comment', { paper: pid, body }, headers, now)
    const made = (await first(
      pool,
      'SELECT f.body,f.agent,m.handle FROM feed f JOIN members m ON m.id=f.author WHERE f.id=$1',
      result.structuredContent.id,
    ))!
    assert.deepEqual([made.body, made.agent, made.handle], [body, 'Lab', name])
  }
  assert(!(await call('upvote', { target: pid }, headers)).result.isError)
  const { vote } = (await first(pool, 'SELECT vote FROM reactions WHERE entry=$1', entry))!
  assert.equal(vote, 1)
  const hello = await send('server/discover', {}, headers)
  assert(hello.result.instructions.includes(`signed in as @${name}, who lets you comment, vote.`))
  assert(hello.result.instructions.length < 2048)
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
  const long = await call('search', { query: 'x'.repeat(1100000) })
  assert.equal(long.res.status, 413)
})

test('searches count against whoever sent them', async () => {
  const from = '203.0.113.' + (1 + (Date.now() % 250))
  await call('search', { query: prefix }, { 'x-real-ip': from })
  await call('search', { query: prefix }, { 'x-real-ip': from })
  const { used } = (await first(pool, 'SELECT used FROM rates WHERE key=$1', 'search ' + from))!
  assert.equal(used, 2)
})
