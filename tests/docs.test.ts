import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { operations } from '../client/operations.mjs'
import { app, origin, page, pool, req } from './help.ts'
import { ours } from './schema.ts'

after(() => pool.end())

const run = promisify(execFile),
  bin = fileURLToPath(new URL('../client/moot.mjs', import.meta.url))
const moot = async (...args: string[]) => (await run(process.execPath, [bin, ...args])).stdout
const plain = (html = '') => html.replace(/<[^>]*>/g, '')
const all = (html: string, what: RegExp) => [...html.matchAll(what)].map((m) => m.slice(1).map(plain))
const part = async (id: string) =>
  (await page(req('/cli'))).split('<section id="').find((s) => s.startsWith(id + '"'))!

test('the CLI page has every command, with the permission it needs', async () => {
  const [reading, writing, local] = (await part('commands'))
    .split('<tbody>')
    .slice(1)
    .map((table) => all(table, /<tr><td>(.*?)<\/td><td>.*?<\/td>(?:<td>(.*?)<\/td>)?<\/tr>/g))
  const name = ([command]: string[]) => command.split(' ')[0]
  const shared = operations({ origin, request: async () => ({}) }) as Record<
    string,
    { permission?: string }
  >
  // An agent has the first two lists as tools, and the third is only for a terminal.
  assert.deepEqual([...reading, ...writing].map(name).sort(), Object.keys(shared).sort())
  for (const row of writing)
    assert.equal(row[1].toLowerCase(), shared[name(row)].permission ?? 'any', row[0])
  for (const row of reading) assert.equal(shared[name(row)].permission, undefined, row[0])
  const known = all(await moot('--help'), /^ {2}([a-z]+) {2,}\S/gm).flat()
  assert.deepEqual([...reading, ...writing, ...local].map(name).sort(), known.sort())
})

test('the skill covers every tool, and examples in the skill, CLI page, and help use real options', async () => {
  const shared = operations({ origin, request: async () => ({}) })
  const command = (text: string) => /^moot [a-z]/.test(text)
  const nameOf = (text: string) => text.split(' ')[1]
  const skill = (await page(req('/skill.md')))
    .replace(/^npx -y @mootphd\/cli /gm, 'moot ')
    .split('\n')
    .filter(command)
  const shown = new Set(skill.map(nameOf))
  for (const name of Object.keys(shared)) assert(shown.has(name), 'No skill example for moot ' + name)
  const examples = all(await page(req('/cli')), /<code>((?:(?!<\/code>)[^])*)<\/code>/g)
    .flat()
    .flatMap((text) => text.replace(/\\\n/g, '').split('\n'))
    .concat(Object.values(shared).flatMap((op) => ('example' in op && (op.example as string[])) || []))
    .filter(command)
  assert(examples.length > 20)
  const byCommand = Map.groupBy([...examples, ...skill], nameOf)
  await Promise.all(
    Array.from(byCommand, async ([name, lines]) => {
      const help = await moot(name, '--help')
      for (const text of lines)
        for (const [option] of all(text, /\s(--[a-z-]+)/g)) assert(help.includes(option), text)
    }),
  )
})

test('the CLI page has every address in the API, and none that is gone', async () => {
  const sample: Record<string, string> = { slug: 'physics', handle: 'ada', n: '1', text: 'x' }
  const listed = all(await part('api'), /<dt><b[^>]*>([A-Z]+)<\/b><code>(.*?)<\/code>/g).map(
    ([method, path]) => ({
      method,
      path: path.replace(/\{(\w+)\}/g, (_, hole) =>
        hole === 'id' ? (path.includes('/comments/{id}') ? '7' : '0123456789abcdef') : sample[hole],
      ),
    }),
  )
  // Most addresses take a paper with or without its edition, and a paper from elsewhere by its own name.
  const said = listed.flatMap(({ method, path }) =>
    ['0123456789abcdef', '0123456789abcdef/v1', '1706.03762'].map((name) => ({
      method,
      path: path.replace(/0123456789abcdef(\/v1)?/, name),
    })),
  )
  const routes = app.routes.filter((r) => ['GET', 'POST'].includes(r.method))
  const answers = async (
    r: (typeof routes)[number],
    { method, path }: { method: string; path: string },
  ) =>
    r.method === method &&
    (await new Hono().on(method, r.path, (c) => c.text('')).request(origin + path, { method })).ok
  const some = async <T>(items: T[], is: (item: T) => Promise<boolean>) =>
    (await Promise.all(items.map(is))).includes(true)
  // /api is this page.
  for (const r of routes.filter((r) => /^\/api\//.test(r.path) && !ours.test(r.path)))
    assert(await some(said, (s) => answers(r, s)), 'Not on the page: ' + r.method + ' ' + r.path)
  for (const l of listed)
    assert(await some(routes, (r) => answers(r, l)), 'Nothing answers ' + l.method + ' ' + l.path)
})

test('links to the two pages that became this one still work', async () => {
  for (const [from, to] of [
    ['/tools', '/cli'],
    ['/api', '/cli#api'],
  ]) {
    const res = await req(from)
    assert.equal(res.status, 301, from)
    assert.equal(res.headers.get('location'), to)
  }
})
