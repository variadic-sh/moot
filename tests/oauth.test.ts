import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import https from 'node:https'
import { Readable } from 'node:stream'
import { find, outside } from '../src/apps.ts'
import { first } from '../src/db.ts'
import {
  app,
  connect,
  dir,
  form,
  json,
  origin,
  page,
  pool,
  prefix,
  req,
  signup,
  type Http,
} from './help.ts'

after(() => pool.end())

const back = 'https://chat.example/answer'
const verifier = 'v'.repeat(43)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const register = (fields: object) =>
  req('/api/oauth/register', { client_name: 'Chat', redirect_uris: [back], ...fields })
const registered = async (fields: object = {}) => (await json(register(fields))).client_id as string
// Where an app sends someone. A field set to nothing is left out.
const asking = (fields: Record<string, string | undefined>) =>
  '/connect?' +
  new URLSearchParams(
    Object.entries({
      response_type: 'code',
      redirect_uri: back,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: origin + '/mcp',
      state: 'a b&c',
      ...fields,
    }).filter((pair): pair is [string, string] => pair[1] !== undefined),
  )
const yes = { answer: 'allow', name: 'My chat', permissions: ['comment', 'vote'], days: '30' }
// Someone allows it, and the app gets its code.
const allowed = async (http: Http, url: string, fields: Parameters<typeof form>[0] = yes) =>
  Object.fromEntries(new URL(dir(await http(url, form(fields)))).searchParams)
const trade = (fields: Record<string, string>) =>
  app.request(origin + '/api/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      ...{ grant_type: 'authorization_code', redirect_uri: back, code_verifier: verifier },
      ...fields,
    }),
  })
const ticked = (text: string) => [...text.matchAll(/value="(\w+)" checked/g)].map((m) => m[1])
const waiting = async () => (await first(pool, 'SELECT count(*)::int AS n FROM grants'))!.n as number
// Another site, and what it says about its app.
function site(documents: Record<string, unknown>, status = 200) {
  const asked: string[] = []
  const get = ((url: string, _: object, done: (res: object) => void) => {
    asked.push(url)
    const text = typeof documents[url] === 'string' ? documents[url] : JSON.stringify(documents[url])
    done(Object.assign(Readable.from([Buffer.from(text as string)]), { statusCode: status }))
    return { on: () => {} }
  }) as unknown as typeof https.get
  const { mock: watch } = mock.method(https, 'get', get)
  return { asked, close: () => watch.restore() }
}

test('an app finds out how to sign someone in', async () => {
  const [about, same, server] = await Promise.all(
    ['oauth-protected-resource/mcp', 'oauth-protected-resource', 'oauth-authorization-server'].map(
      async (name) => {
        const res = await req('/.well-known/' + name)
        assert.equal(res.headers.get('access-control-allow-origin'), '*')
        return json(res)
      },
    ),
  )
  assert.deepEqual(about, same)
  assert.equal(about.resource, origin + '/mcp')
  assert.deepEqual(about.authorization_servers, [server.issuer])
  assert.equal(server.issuer, origin)
  for (const name of ['authorization', 'token', 'registration'])
    assert(server[name + '_endpoint'].startsWith(origin + '/'), name)
})

test('the page ticks what an app was just refused, though the app asks for the same as before', async () => {
  const url = asking({ client_id: await registered(), scope: 'comment vote' }),
    http = await signup(prefix + 'more'),
    { token } = await connect(http, 'vote'),
    seen = async () => ticked(await page(http(url)))
  assert.deepEqual(await seen(), ['comment', 'vote'])
  const refused = await app.request(origin + '/mcp', {
    method: 'POST',
    headers: {
      ...{ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      Authorization: 'Bearer ' + token,
    },
    body: JSON.stringify({
      ...{ jsonrpc: '2.0', id: 1, method: 'tools/call' },
      params: { name: 'openken_draft', arguments: {} },
    }),
  })
  assert.equal(refused.status, 403)
  assert.deepEqual(await seen(), ['comment', 'vote', 'draft'])
  // Nobody else's page changes, and once they have answered, neither does theirs.
  const other = await signup(prefix + 'other')
  assert.deepEqual(ticked(await page(other(url))), ['comment', 'vote'])
  await allowed(http, url)
  assert.deepEqual(await seen(), ['comment', 'vote'])
})

test('an app gets a token once someone allows it, and only once', async () => {
  const id = await registered(),
    url = asking({ client_id: id, scope: 'draft vote whatever constructor' })
  assert.equal(dir(await req(url)), '/signin?next=' + encodeURIComponent(url))
  const http = await signup(prefix + 'allows')
  const asked = await http(url),
    text = await page(asked)
  // The form on this page may end up anywhere the app passes it on to. Everything else is as strict as ever.
  const policy = (res: Response) => res.headers.get('content-security-policy')!
  assert.equal(policy(asked) + "; form-action 'self'", policy(await http('/settings')))
  assert(text.includes(`Let chat.example act as @${prefix}allows?`) && text.includes('value="Chat"'))
  assert.deepEqual(ticked(text), ['vote', 'draft'])
  assert.equal((await http(url, form({ ...yes, permissions: [] }))).status, 400)

  const { code, state, iss } = await allowed(http, url)
  assert.deepEqual([state, iss], ['a b&c', origin])
  // The code is worth a token, so the database holds only its hash.
  assert.equal(await first(pool, 'SELECT FROM grants WHERE code=$1', code), undefined)
  const res = await trade({ code, client_id: id }),
    made = await json(res)
  assert.deepEqual(
    [res.status, made.token_type, made.expires_in, made.scope],
    [200, 'Bearer', 30 * 86400, 'comment vote'],
  )
  assert.match(res.headers.get('cache-control')!, /no-store/)
  const me = await json(req('/api/me', undefined, { authorization: 'Bearer ' + made.access_token }))
  assert.deepEqual(
    [me.handle, me.token, me.permissions],
    [prefix + 'allows', 'My chat', ['comment', 'vote']],
  )
  assert.match(await page(http('/settings')), /My chat/)

  const again = await trade({ code, client_id: id })
  assert.deepEqual([again.status, (await json(again)).error], [400, 'invalid_grant'])
  const never = await allowed(http, url, { ...yes, days: '0' })
  assert.equal((await json(trade({ code: never.code, client_id: id }))).expires_in, undefined)
})

test('a code is no use to anyone else, and one wrong try ends it', async () => {
  const http = await signup(prefix + 'guards'),
    id = await registered(),
    other = await registered({ client_name: 'Other' }),
    url = asking({ client_id: id })
  for (const wrong of [
    { client_id: other },
    { code_verifier: 'w'.repeat(43) },
    { redirect_uri: 'https://chat.example/other' },
  ] as Record<string, string>[]) {
    const { code } = await allowed(http, url)
    assert.equal((await json(trade({ code, client_id: id, ...wrong }))).error, 'invalid_grant')
    assert.equal((await json(trade({ code, client_id: id }))).error, 'invalid_grant')
  }
  const { code } = await allowed(http, url)
  assert.equal((await json(trade({ code, client_id: id, code_verifier: '' }))).error, 'invalid_request')
  assert.equal(
    (await json(trade({ code, client_id: id, grant_type: 'password' }))).error,
    'unsupported_grant_type',
  )
  await pool.query("UPDATE grants SET expires=now()-interval '1 second'")
  assert.equal((await json(trade({ code, client_id: id }))).error, 'invalid_grant')

  const left = await allowed(http, url)
  assert.equal((await http('/settings/close', form({ handle: prefix + 'guards' }))).status, 200)
  assert.equal((await json(trade({ code: left.code, client_id: id }))).error, 'invalid_grant')
})

test('someone who does not allow it gives nothing', async () => {
  const http = await signup(prefix + 'declines'),
    url = asking({ client_id: await registered() }),
    before = await waiting()
  assert.deepEqual(await allowed(http, url, { answer: 'deny' }), {
    ...{ error: 'access_denied', state: 'a b&c', iss: origin },
  })
  assert.equal(await waiting(), before)
  // Another site cannot press the button for them.
  const forced = await app.request(origin + url, {
    method: 'POST',
    headers: { origin: 'https://chat.example', cookie: http.cookie },
    body: form(yes),
  })
  assert.equal(forced.status, 403)
  assert.equal(await waiting(), before)
})

test('a request that is wrong in any way stops at this site', async () => {
  const http = await signup(prefix + 'checks'),
    id = await registered(),
    [body, proof] = id.split('.'),
    evil = Buffer.from(JSON.stringify(['Chat', 'https://evil.example/'])).toString('base64url'),
    before = await waiting()
  assert.equal((await http(asking({ client_id: id }))).status, 200)
  for (const wrong of [
    { client_id: undefined },
    { client_id: 'chat' },
    { client_id: evil + '.' + proof },
    { client_id: body + '.' },
    { redirect_uri: undefined },
    { redirect_uri: 'https://evil.example/answer' },
    { redirect_uri: back + '/more' },
    { redirect_uri: back + '?to=evil' },
    { redirect_uri: 'https://chat.example:8443/answer' },
    { redirect_uri: 'http://chat.example/answer' },
    { response_type: 'token' },
    { code_challenge: undefined },
    { code_challenge: 'short' },
    { code_challenge_method: 'plain' },
    { code_challenge_method: undefined },
    { resource: undefined },
    { resource: 'https://evil.example/mcp' },
    { resource: origin + '.evil.example/mcp' },
  ]) {
    const url = asking({ client_id: id, ...wrong })
    for (const res of [await http(url), await http(url, form(yes))]) {
      assert.equal(res.status, 400, JSON.stringify(wrong))
      assert.equal(res.headers.get('location'), null)
      assert.doesNotMatch(await page(res), /evil\.example/)
    }
  }
  assert.equal(await waiting(), before)
})

test('an app can only be answered where a browser runs nothing it is sent', async () => {
  for (const uri of [
    'javascript:alert(1)',
    'javascript://chat.example/%0aalert(1)',
    'JavaScript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'http://chat.example/',
    'http://localhost.evil.example/',
    'https://me@chat.example/',
    'https://chat.example/#x',
    'https://chat;script-src.example/',
    'ms-word:ofe|u|https://evil.example/a',
    'webcal://evil.example/a.ics',
    'smb://evil.example/a',
    'web+x://evil.example/',
    'editor:evil.example',
    'nonsense',
    '',
  ]) {
    const res = await register({ redirect_uris: [back, uri] })
    assert.deepEqual([res.status, (await json(res)).error], [400, 'invalid_redirect_uri'], uri)
  }
  for (const redirect_uris of [undefined, [], [7], 'https://chat.example/', Array(21).fill(back)])
    assert.equal((await register({ redirect_uris })).status, 400)
  assert.equal((await register({ client_name: 'x'.repeat(5000) })).status, 201)

  // An app on the same device takes whichever port is free, and nobody can check what it is called.
  const http = await signup(prefix + 'local'),
    client_id = await registered({
      client_name: 'Editor <b>',
      redirect_uris: ['http://127.0.0.1/answer', 'editor://openken/answer'],
    })
  for (const redirect_uri of ['http://127.0.0.1:50123/answer', 'editor://openken/answer']) {
    const text = await page(http(asking({ client_id, redirect_uri })))
    assert.match(text, /Let an app on this device act as/)
    assert.match(text, /says it is Editor &lt;b&gt;, which OpenKen cannot check/)
    const to = dir(await http(asking({ client_id, redirect_uri }), form(yes)))
    assert(to.startsWith(redirect_uri + '?code='), to)
  }
  for (const redirect_uri of ['http://127.0.0.1:50123/other', 'http://localhost:50123/answer'])
    assert.equal((await http(asking({ client_id, redirect_uri }))).status, 400)
})

test('an app that goes by an address is what it says there', async () => {
  const http = await signup(prefix + 'reads'),
    at = (name: string) => `https://${prefix}.example/${name}.json`,
    about = (name: string, more = {}) => ({
      ...{ client_id: at(name), client_name: 'Chat', redirect_uris: [back] },
      ...more,
    })
  const { asked, close } = site({
    [at('good')]: about('good'),
    [at('stolen')]: about('good'),
    [at('empty')]: about('empty', { redirect_uris: [] }),
    [at('runs')]: about('runs', { redirect_uris: ['javascript:alert(1)'] }),
    [at('long')]: about('long', { more: 'x'.repeat(70000) }),
    [at('text')]: 'hello',
    [at('none')]: null,
  })
  const url = asking({ client_id: at('good') })
  assert.match(await page(http(url)), /Let chat\.example act as/)
  const { code } = await allowed(http, url)
  assert.equal((await trade({ code, client_id: at('good') })).status, 200)
  // What it said counts for a while.
  assert.deepEqual(asked, [at('good')])
  for (const name of ['stolen', 'empty', 'runs', 'long', 'text', 'none'])
    assert.equal((await http(asking({ client_id: at(name) }))).status, 400, name)
  assert.equal(asked.length, 7)
  for (const id of [
    `http://${prefix}.example/good.json`,
    `https://${prefix}.example/`,
    `https://${prefix}.example:8443/good.json`,
    `https://${prefix}.example/a/../good.json`,
    `https://me@${prefix}.example/good.json`,
    `https://${prefix}.example/good.json#x`,
    'https://localhost/good.json',
    'https://127.0.0.1/good.json',
    'https://2130706433/good.json',
    'https://[::1]/good.json',
    'https://',
  ])
    assert.equal((await http(asking({ client_id: id }))).status, 400, id)
  assert.equal(asked.length, 7, 'It asked for an address that it should have refused.')
  close()
  const moved = site({ [at('moved')]: about('moved') }, 302)
  assert.equal((await http(asking({ client_id: at('moved') }))).status, 400)
  moved.close()
  // A site can answer in a way that Node never mentions.
  const stop = new AbortController(),
    time = mock.method(AbortSignal, 'timeout', () => stop.signal),
    silent = mock.method(https, 'get', () => ({ on: () => setTimeout(() => stop.abort(), 20) }))
  assert.equal((await http(asking({ client_id: at('silent') }))).status, 400)
  silent.mock.restore()
  time.mock.restore()
})

test('this server asks nothing of its own network', async () => {
  for (const address of [
    ...[
      '127.0.0.1',
      '10.0.0.1',
      '172.31.9.9',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
    ],
    ...['224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fd12::1'],
    ...[
      'fe80::1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::1',
      '2001::1',
      '2001:db8::1',
      'ff02::1',
      'example.com',
    ],
  ])
    assert.equal(outside(address), false, address)
  for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '2a00:1450::1'])
    assert.equal(outside(address), true, address)
  for (const all of [true, false]) {
    const [error, found] = await new Promise<[Error | null, unknown]>((resolve) =>
      find('localhost', { all }, (...said) => resolve([said[0], said[1]])),
    )
    assert.match(error!.message, /not on the public internet/)
    assert.equal(found, '')
  }
})
