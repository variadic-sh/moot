import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import nunjucks from 'nunjucks'
import type { Context } from 'hono'
import type { Member } from './board.ts'
import { nonce } from './db.ts'
import { labels, link } from './paper.ts'

export type Env = { Variables: { member: Member | undefined } }
export type Ctx = Context<Env>
export const base = existsSync(new URL('./templates', import.meta.url))
  ? new URL('./', import.meta.url)
  : new URL('../', import.meta.url)
const copy = JSON.parse(readFileSync(new URL('copy.json', base), 'utf8'))
const engine = new nunjucks.Environment(
  new nunjucks.FileSystemLoader(fileURLToPath(new URL('templates', base))),
  { autoescape: true },
)
engine.addFilter('age', (date: Date) => {
  const seconds = Math.max(0, (Date.now() - new Date(date).getTime()) / 1000)
  return seconds < 60
    ? 'now'
    : seconds < 3600
      ? Math.floor(seconds / 60) + 'm'
      : seconds < 86400
        ? Math.floor(seconds / 3600) + 'h'
        : seconds < 604800
          ? Math.floor(seconds / 86400) + 'd'
          : new Date(date).toISOString().slice(0, 10)
})
engine.addFilter('day', (date: Date) => new Date(date).toISOString().slice(0, 10))
engine.addFilter('filesizeformat', (n: number) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KiB'))
engine.addFilter('signed', (n: number) => (n > 0 ? '+' : '') + n)
export const demo =
  process.env.OPENKEN_DEMO === '1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.BETTER_AUTH_URL ?? '')
export function url(path: string, args: Record<string, unknown>) {
  const q = new URLSearchParams()
  for (const [key, value] of Object.entries(args))
    if (value !== undefined && value !== '' && key !== '__keywords') q.set(key, String(value))
  return path + (q.size ? '?' + q : '')
}
function urlFor(name: string, args: Record<string, string> = {}) {
  if (name === 'unlisted') return process.env.BETTER_AUTH_URL + '/preview/' + args.key
  const paths: Record<string, string> = {
    index: '/board',
    auth: '/account',
    enter_demo: '/demo',
    notes_index: '/notes',
  }
  return url(paths[name], args)
}
export function view(c: Ctx, name: string, fields: Record<string, unknown> = {}) {
  const member = c.get('member')
  const args = c.req.query()
  return c.html(
    engine.render(name + '.html', {
      copy,
      link,
      labels,
      config: { DEMO: demo },
      g: { user: member },
      uid: member?.id,
      request: { path: c.req.path, args, endpoint: name },
      nonce,
      url_for: urlFor,
      url,
      ...fields,
    }),
  )
}
