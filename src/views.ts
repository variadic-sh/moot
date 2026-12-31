import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import nunjucks from 'nunjucks'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { did, doer, reasons, type Member } from './entries.ts'
import { orcid } from './orcid.ts'
import { nonce } from './db.ts'
import { at, lab, origin, page, sources } from './names.ts'
import { excerpt, prose } from './tex.ts'
import { paint, printed } from './paint.ts'
import { imageType, isPdf, kinds, labels, link, pdfjs } from './paper.ts'
import { level } from './reputation.ts'

export type Env = {
  Variables: { member: Member | undefined; newcomer: string | undefined; unread: number | undefined }
}
export type Ctx = Context<Env>
// Who runs this copy of the site. Its terms and privacy policy speak for them, so without a name it has neither.
export const legal = () =>
  process.env.OPERATOR && process.env.CONTACT
    ? {
        operator: process.env.OPERATOR,
        contact: process.env.CONTACT,
        address: process.env.COPYRIGHT_ADDRESS,
        phone: process.env.COPYRIGHT_PHONE,
        changed: '2026-12-29',
        terms: { changed: change.told, from: change.from > today() ? change.from : null },
      }
    : null
export const today = () => new Date().toISOString().slice(0, 10)
// The last change to the terms. They promise everyone an email 30 days before one applies, and until then the page marks
// what is new.
export const change = {
  told: '2026-12-31',
  from: '2027-01-30',
  about:
    'In 30 days, Moot’s terms will say two new things. Each person gets one account, and an account that uses far more ' +
    'space than others, or uses Moot to store files that aren’t part of a paper, can be limited or suspended. Nothing else changes.',
}
export const base = existsSync(new URL('./templates', import.meta.url))
  ? new URL('./', import.meta.url)
  : new URL('../', import.meta.url)
// A file's address changes with what is in it, so a browser can keep it for good.
const marks = new Map(
  readdirSync(new URL('static/', base)).map((name) => [
    name,
    createHash('sha256')
      .update(readFileSync(new URL('static/' + name, base)))
      .digest('hex')
      .slice(0, 12),
  ]),
)
export const asset = (name: string) => `/static/${name}?v=${marks.get(name)}`
export const kept = (name: string, mark?: string) => mark !== undefined && mark === marks.get(name)
const copy = JSON.parse(readFileSync(new URL('copy.json', base), 'utf8'))
export const skill = readFileSync(new URL('skills/moot/SKILL.md', base), 'utf8')
const engine = new nunjucks.Environment(
  new nunjucks.FileSystemLoader(fileURLToPath(new URL('templates', base))),
  { autoescape: true },
)
engine.addFilter('age', (date: Date, days = 7) => {
  const seconds = Math.max(0, (Date.now() - new Date(date).getTime()) / 1000)
  return seconds < 60
    ? 'now'
    : seconds < 3600
      ? Math.floor(seconds / 60) + 'm'
      : seconds < 86400
        ? Math.floor(seconds / 3600) + 'h'
        : seconds < 86400 * days
          ? Math.floor(seconds / 86400) + 'd'
          : called(date, new Date(date).getUTCFullYear() === new Date().getUTCFullYear())
})
// A date in words. The year goes without saying when it is this one.
const called = (date: Date, recent = false) =>
  new Date(date).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(!recent && { year: 'numeric' }),
  })
engine.addFilter('date', (date: Date) => called(date))
engine.addFilter(
  'utc',
  (date: Date) => new Date(date).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
)
engine.addFilter('day', (date: Date) => new Date(date).toISOString().slice(0, 10))
engine.addFilter('size', (n: number) => {
  const step = n < 1024 ? 0 : n < 1048576 ? 1 : n < 1073741824 ? 2 : 3
  return +(n / 1024 ** step).toFixed(1) + ' ' + ['bytes', 'KB', 'MB', 'GB'][step]
})
engine.addFilter('tex', (text: unknown, limit?: number) => {
  const value = String(text ?? '')
  return new nunjucks.runtime.SafeString(prose(limit ? excerpt(value, limit) : value))
})
engine.addFilter('names', names)
engine.addFilter('paint', (text: unknown) => new nunjucks.runtime.SafeString(paint(String(text))))
engine.addFilter('printed', (text: unknown) => new nunjucks.runtime.SafeString(printed(String(text))))
// A thread about a paper on another site.
export const thread = (t: { id: string }) => 'https://news.ycombinator.com/item?id=' + t.id
engine.addFilter('digits', (n: number) => n.toLocaleString('en'))
engine.addFilter('signed', (n: number) => (n > 0 ? '+' : '') + n)
// The version is in the path, so one page never mixes files from two releases.
const pdfjsPath =
  '/static/pdfjs/' + JSON.parse(readFileSync(new URL('package.json', pdfjs), 'utf8')).version + '/'
// Where an entry lives, and under which its votes go.
export const address = (p: { id?: number; root?: number | null; paper: string }) =>
  p.root ? '/comments/' + p.id : at(p.paper)
// A paper can have thousands of authors.
export function names(all: string[], most = 3) {
  if (all.length <= most + 1) return all.join(', ')
  return all.slice(0, most).join(', ') + ' and ' + (all.length - most).toLocaleString('en') + ' others'
}
export function url(path: string, args: Record<string, unknown>) {
  const q = new URLSearchParams()
  for (const [key, value] of Object.entries(args))
    if (value !== undefined && value !== '' && key !== '__keywords') q.set(key, String(value))
  return path + (q.size ? '?' + q : '')
}
function urlFor(name: string, args: Record<string, string> = {}) {
  if (name === 'unlisted') return process.env.BETTER_AUTH_URL + '/preview/' + args.key
  const paths: Record<string, string> = {
    auth: '/signin',
    comments: '/comments',
  }
  return url(paths[name], args)
}
export function view(c: Ctx, name: string, fields: Record<string, unknown> = {}) {
  const member = c.get('member')
  const args = c.req.query()
  return c.html(
    engine.render(name + '.html', {
      copy,
      kinds,
      link,
      address,
      did,
      doer,
      at,
      page,
      origin,
      lab,
      sources,
      thread,
      level,
      labels,
      reasons,
      asset,
      site: new URL(process.env.BETTER_AUTH_URL!).origin,
      unread: c.get('unread'),
      orcid: orcid(),
      legal: legal(),
      imageType,
      isPdf,
      pdfjs: pdfjsPath,
      g: { user: member },
      uid: member?.id,
      compact: (args.view ?? getCookie(c, 'view')) === 'compact',
      request: { path: c.req.path, args, endpoint: name },
      nonce,
      url_for: urlFor,
      url,
      ...fields,
    }),
  )
}
