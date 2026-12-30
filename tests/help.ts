import assert from 'node:assert/strict'
import https from 'node:https'
import { database, nonce, required } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { createApp } from '../src/app.ts'
import { chosen } from '../src/boards.ts'
import { listing } from '../src/listing.ts'
import { draft, edition, publish, unpack } from '../src/paper.ts'
import type { Member } from '../src/entries.ts'
import { matches } from './schema.ts'

// No test asks another site for anything. One that needs an answer from somewhere gives it. The site may go on without the
// answer, so the suite fails here.
const ask = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const { hostname, href } = new URL(input instanceof Request ? input.url : input)
  if (hostname === '127.0.0.1') return ask(input, init)
  return none(href)
}
function none(href: string): never {
  process.exitCode = 1
  console.error('A test asked for ' + href)
  throw Error('A test asked for ' + href)
}
https.get = (url: unknown) => none(String(url))

// A migrated database, and a site running on it. Each suite makes its own accounts, so suites can share one database.
const connection = process.env.TEST_DATABASE_URL
assert(connection && connection !== process.env.DATABASE_URL, 'Use a separate test database.')
export const pool = database(connection)
await migrate(pool)
export const app = createApp(pool)
export const origin = process.env.BETTER_AUTH_URL!
export const prefix = 't' + nonce(4)

export type Body = FormData | Record<string, unknown>
// What a page that refused something says, for when a test did not expect it to.
const refusals = new WeakMap<Response, string>()
// With null for a body, it posts nothing.
export async function req(path: string, body?: Body | null, headers: Record<string, string> = {}) {
  const json = body && !(body instanceof FormData),
    method = body === undefined ? 'GET' : 'POST'
  const res = await app.request(origin + path, {
    method,
    headers: { origin, ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(body) : (body as FormData | undefined),
  })
  await matches(method, origin + path, body ?? undefined, res, 'authorization' in headers)
  if (res.status >= 400) {
    const text = await res.clone().text()
    refusals.set(res, (/<main[^]*<\/main>/.exec(text)?.[0] ?? text).replace(/<[^>]*>/g, ' ').trim())
  }
  return res
}
export function form(input: Record<string, string | string[]>) {
  const data = new FormData()
  for (const [key, value] of Object.entries(input)) for (const v of [value].flat()) data.append(key, v)
  return data
}
export const dir = (res: Response) => {
  assert.equal(res.status, 303, `Answered ${res.status}. ${refusals.get(res) ?? ''}`)
  return res.headers.get('location')!
}
export const jar = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((x) => x.split(';')[0])
    .join('; ')
export const page = async (res: Response | Promise<Response>) => (await res).text()
export const json = async (res: Response | Promise<Response>) => (await res).json()

// Asks for a code on one of the two pages, and enters it. With no email set up, the site shows the code itself.
export async function enter(email: string, at = '/signin') {
  const code = /code <code>(\d{6})</.exec(await page(req(at, form({ email }))))
  assert(code, 'No code for ' + email)
  const entered = await req('/code', form({ email, code: code[1] }))
  assert.equal(dir(entered), '/papers')
  return entered
}
// Someone in a browser, signed up under a handle.
export async function signup(name: string) {
  const cookie = jar(await enter(name + '@example.com', '/signup'))
  const http = Object.assign((path: string, body?: FormData) => req(path, body, { cookie }), { cookie })
  assert.equal(dir(await http('/handle?next=/workspace', form({ handle: name }))), '/workspace')
  return http
}
export type Http = Awaited<ReturnType<typeof signup>>
// Their agent, with a token that allows what is named.
export async function connect(http: Http, ...permissions: string[]) {
  const made = await page(http('/tokens', form({ name: 'Lab', permissions, days: '30' })))
  const token = /moot_[0-9A-Za-z]{42}/.exec(made)![0]
  return Object.assign(
    (path: string, body?: Body | null, key?: string) =>
      req(path, body, { authorization: 'Bearer ' + token, ...(key ? { 'Idempotency-Key': key } : {}) }),
    { token },
  )
}

// An account with no sign-in, for tests that call the site's own functions.
export async function person(name: string, moderator = false, reputation = 0): Promise<Member> {
  const row = await required(
    pool,
    'INSERT INTO members(handle,name,moderator,reputation) VALUES($1,$2,$3,$4) RETURNING id,handle,name,reputation,moderator',
    ...[prefix + name, 'Person ' + name, moderator, reputation],
  )
  return row as Member
}
// Someone whose votes earn an author reputation.
export const regular = (name: string) => person(name, false, 10)
export const reputation = async (id: number) =>
  (await required(pool, 'SELECT reputation FROM members WHERE id=$1', id)).reputation as number
export async function paper(
  author: Member,
  input: Record<string, string | string[]> = {},
  from?: string,
) {
  const id = await draft(
    pool,
    author,
    form({ source: '# A paper\n\nIts text.', boards: 'Physics', ...input }),
    from,
  )
  const { digest } = await required(pool, 'SELECT digest FROM drafts WHERE id=$1', id)
  const url = await publish(pool, author, id, digest),
    [, pid, version] = /^\/papers\/(\w+)\/v(\d+)$/.exec(url)!
  const row = await edition(pool, pid, Number(version))
  const { id: entry } = await required(pool, 'SELECT id FROM entries WHERE paper=$1', pid)
  return { url, pid, row, m: unpack(row), entry: entry as number }
}
// One page of the papers someone sees.
export type Asked = Parameters<typeof listing>[1] & { board?: string; following?: string }
export const listed = async (query: Asked, uid = 0, size = 25) =>
  listing(pool, query, await chosen(pool, query.board, query.following === '1' ? uid : 0), uid, size)
