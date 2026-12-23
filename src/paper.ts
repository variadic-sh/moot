import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import MarkdownIt from 'markdown-it'
import { load } from 'cheerio'
import { zip, type AsyncZipOptions } from 'fflate'
import type { Pool, PoolClient } from 'pg'
import type { Fields, Member } from './board.ts'
import { approved, insertEntry, once } from './board.ts'
import { bucketEnabled, getBlob, putBlob } from './blobs.ts'
import { check, clean, first, hash, integer, nonce, required, tx, type DB } from './db.ts'
import getEdition from './queries/edition.sql'

export const kinds = [
  'Comment',
  'Question',
  'Reproduced',
  'Could not reproduce',
  'Counterexample',
  'Correction',
]
export const limit = 48 * 1024 * 1024
type FileInfo = { name: string; role: string; bytes: number; sha256: string }
export type Manifest = {
  schema: number
  paper: string
  version: number
  previous: string | null
  title: string
  byline: string
  summary: string
  license: string
  change: string
  references: { target: string; label: string }[]
  tags?: string[]
  topic?: string
  files: FileInfo[]
  discussion?: string
  origin?: string
}
export type RecordRow = { manifest: string; digest: string }
export const link = (m: Manifest) => '/papers/' + m.paper + '/v' + m.version
export const labels = (m: Manifest) => m.tags ?? (m.topic ? [m.topic] : [])
export const isPdf = (file: { name: string }) => /\.pdf$/i.test(file.name)
export function unpack(row: { manifest?: string; digest?: string }) {
  check(row.manifest && row.digest, 'Missing edition.', 409)
  check(hash(row.manifest) === row.digest, 'Manifest verification failed.', 409)
  return JSON.parse(row.manifest) as Manifest
}
export async function edition(db: DB, paper: string, version: number) {
  const row = await getEdition.run(db, { paper, version })
  check(row, 'Edition not found.', 404)
  return row
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    )
  return value
}
export async function store(db: DB, name: string, data: Buffer, role: string) {
  check(
    data.length &&
      name.length <= 500 &&
      name
        .split('/')
        .every(
          (p) =>
            p && p === p.trim() && !p.startsWith('.') && !p.endsWith('.') && Buffer.byteLength(p) <= 240,
        ) &&
      !/[\x00-\x1f:\x7f\\]/.test(name),
    'Empty file or invalid filename.',
  )
  const sha256 = hash(data)
  if (bucketEnabled()) await putBlob(sha256, data)
  else await db.query('INSERT INTO blobs VALUES($1,$2) ON CONFLICT DO NOTHING', [sha256, data])
  return { name, bytes: data.length, sha256, role }
}
export async function read(db: DB, file: FileInfo) {
  check(file, 'File not found.', 404)
  let data: Buffer | null = null
  if (bucketEnabled()) data = await getBlob(file.sha256)
  if (!data) {
    const row = await first(db, 'SELECT data FROM blobs WHERE hash=$1', file.sha256)
    check(row, 'File not found.', 404)
    data = row.data as Buffer
  }
  check(hash(data) === file.sha256 && data.length === file.bytes, 'File verification failed.', 409)
  return data
}
export async function content(db: DB, m: Manifest, role: string) {
  const text = (
    await read(
      db,
      m.files.find((f) => f.role === role)!,
    )
  ).toString()
  return role === 'reader' ? text.split('<main>')[1].split('</main>')[0] : text
}
const compress = promisify<Record<string, Uint8Array>, AsyncZipOptions, Uint8Array>(zip)
let turn: Promise<unknown> = Promise.resolve()
// Off the main thread, and one at a time, so a large edition holds up no other page.
export function bundle(db: DB, row: RecordRow & { created: Date | string }) {
  const zipped = turn.then(() => pack(db, row))
  turn = zipped.catch(() => {})
  return zipped
}
async function pack(db: DB, row: RecordRow & { created: Date | string }) {
  const m = unpack(row)
  const files: Record<string, Uint8Array> = { 'manifest.json': Buffer.from(row.manifest) }
  for (const file of m.files) files[file.name] = await read(db, file)
  const stamp = new Date(row.created)
  return compress(files, {
    mtime: new Date(stamp.getTime() + stamp.getTimezoneOffset() * 60000),
    level: 1,
  })
}
const markdown = new MarkdownIt('commonmark', { html: false }).enable('table').disable('image')
// TeX is kept as written, so the text that is cited and fingerprinted is the author's own.
function tex(text: string) {
  const open = /^(?:\$\$|\\\(|\\\[|\$(?=[^\s$]))/.exec(text)?.[0]
  if (!open) return ''
  if (open === '$') return /^\$(?:\\.|[^\\$]){0,2000}?(?<!\s)\$(?!\d)/s.exec(text)?.[0] ?? ''
  const close = open === '$$' ? open : open === '\\(' ? '\\)' : '\\]'
  const end = text.slice(0, 8000).indexOf(close, open.length)
  return end < 0 ? '' : text.slice(0, end + close.length)
}
markdown.inline.ruler.before('escape', 'tex', (state, silent) => {
  const found = tex(state.src.slice(state.pos, Math.min(state.pos + 8000, state.posMax)))
  if (!found) return false
  if (!silent) state.push('text', '', 0).content = found
  state.pos += found.length
  return true
})
markdown.block.ruler.before('fence', 'tex', (state, line, last, silent) => {
  const start = state.bMarks[line] + state.tShift[line]
  if (
    state.sCount[line] - state.blkIndent >= 4 ||
    !/^(?:\$\$|\\\[)/.test(state.src.slice(start, start + 2))
  )
    return false
  const found = tex(state.src.slice(start, start + 8000))
  let next = line
  while (next < last && state.eMarks[next] < start + found.length) next++
  // Something after the formula makes it part of an ordinary paragraph.
  if (!found || next >= last || state.src.slice(start + found.length, state.eMarks[next]).trim())
    return false
  if (silent) return true
  state.line = next + 1
  state.push('paragraph_open', 'p', 1).map = [line, next + 1]
  const token = state.push('inline', '', 0)
  token.content = found
  token.map = [line, next + 1]
  token.children = []
  state.push('paragraph_close', 'p', -1)
  return true
})
function render(source: string) {
  const $ = load(markdown.render(source), {}, false)
  $('a').each((_, el) => {
    if (!/^https?:\/\//i.test($(el).attr('href') ?? '')) $(el).replaceWith($(el).contents())
    else $(el).attr('rel', 'noopener noreferrer')
  })
  let entry = '',
    offset = 0
  function walk(children: ReturnType<ReturnType<typeof $.root>['contents']>) {
    children.each((_, child) => {
      if (child.type === 'text') {
        const text = child.data
        if (text.trim()) $(child).wrap('<span data-at="' + offset + '"></span>')
        entry += text
        offset += [...text].length
      } else if (child.type === 'tag') walk($(child).contents())
    })
  }
  walk($.root().contents())
  check(entry.trim(), 'Empty reading copy.')
  return { entry, html: $.html() }
}
// pdf.js reads PDFs here and, served under /static/pdfjs, in the page.
export const pdfjs = new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))
async function extract(data: Buffer) {
  try {
    if (data.subarray(0, 5).toString() !== '%PDF-')
      return new TextDecoder('utf-8', { fatal: true }).decode(data)
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({
      data: Uint8Array.from(data),
      useSystemFonts: false,
      standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfjs)),
      cMapUrl: fileURLToPath(new URL('cmaps/', pdfjs)),
    })
    try {
      const doc = await task.promise
      check(doc.numPages <= 600, 'Too many pages.')
      let text = ''
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i)
        const { items } = await page.getTextContent()
        for (const item of items) if ('str' in item) text += item.str + (item.hasEOL ? '\n' : ' ')
        text += '\n\n'
        page.cleanup()
        check(text.length <= 500000, 'Reading copy too long.')
      }
      return text
    } finally {
      await task.destroy()
    }
  } catch {
    check(false, 'Add a UTF-8 reading copy for this file.')
  }
}
export function curve(data: Buffer) {
  if (data.length > 131072) return
  const [header, ...lines] = data
    .toString()
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/)
  if (header !== 'x,y' || lines.length > 2048) return
  const points: number[][] = []
  let move = true
  for (const line of lines) {
    if (!line) {
      move = true
      continue
    }
    const cells = line.split(',')
    if (cells.length !== 2 || !cells.every((c) => c.trim() && Math.abs(Number(c)) < 1e100)) return
    points.push([Number(cells[0]), Number(cells[1]), move ? 1 : 0])
    move = false
  }
  if (points.length < 3) return
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1]),
    left = Math.min(...xs),
    bottom = Math.min(...ys)
  const w = Math.max(...xs) - left,
    h = Math.max(...ys) - bottom
  if (Math.max(w, h) < 1e-100) return
  const scale = 98 / Math.max(w, h)
  let path = ''
  const samples = points.map(([x, y, start]) => {
    const a = (54 + (x - left - w / 2) * scale).toFixed(2),
      b = (54 - (y - bottom - h / 2) * scale).toFixed(2)
    path += (start ? 'M' : 'L') + a + ',' + b
    return [x, y, +a, +b]
  })
  return { path, points: samples }
}
export async function save(db: DB, owner: number, m: Manifest, id = nonce(8), expected?: string) {
  const raw = JSON.stringify(stable(m)),
    digest = hash(raw)
  if (expected !== undefined) {
    const result = await db.query(
      'UPDATE drafts SET manifest=$1,digest=$2,share=null WHERE id=$3 AND owner=$4 AND digest=$5',
      [raw, digest, id, owner, expected],
    )
    check(result.rowCount, 'Draft changed.', 409)
  } else
    await db.query('INSERT INTO drafts(id,owner,manifest,digest) VALUES($1,$2,$3,$4)', [
      id,
      owner,
      raw,
      digest,
    ])
  return id
}
function references(input: string) {
  return input
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const [target, ...tail] = line.trim().split(/\s+/)
      check(
        (/^https?:\/\//i.test(target) && URL.canParse(target)) ||
          /^\/papers\/[a-f0-9]{16}\/v[1-9]\d*$/.test(target),
        'Invalid reference.',
      )
      return { target, label: tail.join(' ') || target }
    })
}
function uploads(data: FormData, field: string) {
  return data.getAll(field).filter((f): f is File => typeof f !== 'string' && !!f.name)
}
export async function draft(
  pool: Pool,
  user: Member,
  data: FormData,
  id?: string,
  extra: { discussion?: string; origin?: string } = {},
) {
  const row = id
    ? await required(pool, 'SELECT manifest,digest FROM drafts WHERE owner=$1 AND id=$2', user.id, id)
    : null
  if (row) check(data.get('digest') === row.digest, 'Draft changed.', 409)
  const prior = row ? unpack(row) : null
  const folder = uploads(data, 'folder'),
    originals = uploads(data, 'original')
  const paths = data.getAll('folder-path')
  if (paths.length) {
    check(paths.length === folder.length, 'Check folder paths.')
    for (const [i, path] of paths.entries()) {
      check(
        typeof path === 'string' && path.split('/').at(-1) === folder[i].name,
        'Check folder filenames.',
      )
      folder[i] = new File([folder[i]], path)
    }
  }
  const attached = uploads(data, 'files')
  if (folder.length) {
    check(!originals.length, 'Choose a folder or an entry file.')
    const readmes = folder.filter((f) => /(^|\/)readme\.md$/i.test(f.name))
    const entries = readmes.length ? readmes : folder.filter((f) => /\.(pdf|md|txt)$/i.test(f.name))
    check(entries.length === 1, 'Select a single entry document.')
    originals.push(entries[0])
    attached.push(...folder.filter((f) => f !== entries[0]))
  }
  check(originals.length <= 1, 'Choose one entry document.')
  const original = originals[0]
  const keep =
    prior?.files.filter(
      (f) =>
        (f.role === 'attachment' || (f.role === 'original' && !original)) &&
        !data.getAll('remove').includes(f.name),
    ) ?? []
  check(
    keep.filter((f) => f.role === 'attachment').length + attached.length <= 40,
    'At most 40 supporting files.',
  )
  check(
    keep.reduce((a, f) => a + f.bytes, 0) +
      [...attached, ...originals].reduce((a, f) => a + f.size, 0) <=
      limit,
    '48 MiB maximum.',
    413,
  )
  const bytes = original ? Buffer.from(await original.arrayBuffer()) : undefined
  const raw = data.get('source') || ''
  const source = clean(bytes && (!raw || data.has('extract')) ? await extract(bytes) : raw, 500000)
  const { entry, html } = render(source)
  const title = clean(
    data.get('title') ||
      source
        .split('\n')[0]
        .replace(/^[# ]+/, '')
        .slice(0, 180),
    220,
  )
  const byline = clean(data.get('byline'), 300),
    summary = clean(data.get('summary') || '', 1200, true)
  const escape = markdown.utils.escapeHtml
  return tx(pool, async (db) => {
    const m: Manifest = {
      schema: 2,
      paper: prior?.paper ?? nonce(8),
      version: prior?.version ?? 1,
      previous: prior?.previous ?? null,
      title,
      byline,
      summary,
      tags: await approved(db, data.getAll('tags')),
      license: clean(data.get('license'), 140),
      change: clean(data.get('change') || '', 1000, !prior || prior.version === 1),
      references: references(clean(data.get('refs') || '', 12000, true)),
      discussion: prior?.discussion,
      origin: keep.some((f) => f.role === 'original') ? prior?.origin : undefined,
      ...extra,
      files: [],
    }
    const reader =
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
      escape(title) +
      '</title><style>body{max-width:38em;margin:5% auto;padding:0 6%;font:20px/1.55 Georgia,serif;overflow-wrap:anywhere}pre,table{display:block;overflow:auto}</style><body><header><h1>' +
      escape(title) +
      '</h1><p>' +
      escape(byline) +
      ' / v' +
      m.version +
      '</p><p>' +
      escape(summary) +
      '</p></header><main>' +
      html +
      '</main></body></html>'
    m.files = [
      await store(db, 'source.md', Buffer.from(source), 'source'),
      await store(db, 'entry.txt', Buffer.from(entry), 'entry'),
      await store(db, 'reader.html', Buffer.from(reader), 'reader'),
      ...keep,
    ]
    if (bytes) m.files.push(await store(db, 'original/' + original.name, bytes, 'original'))
    for (const file of attached)
      m.files.push(
        await store(db, 'files/' + file.name, Buffer.from(await file.arrayBuffer()), 'attachment'),
      )
    check(
      new Set(m.files.map((f) => f.name.toLowerCase())).size === m.files.length,
      'Duplicate filename.',
    )
    return save(db, user.id, m, id, row?.digest)
  })
}
export function searchable(m: Manifest, text: string) {
  return [m.title, m.byline, ...labels(m), m.summary, ...m.files.map((f) => f.name), text].join('\n')
}
export async function publish(pool: Pool, user: Member, id: string, digest: unknown) {
  return tx(pool, async (db) => {
    const row = await required(
      db,
      'SELECT * FROM drafts WHERE owner=$1 AND id=$2 FOR UPDATE',
      user.id,
      id,
    )
    check(digest === row.digest, 'Draft changed.', 409)
    const m = unpack(row)
    check(m.version === 1 || m.change, 'Add a revision note.')
    const previous = await first(
      db,
      'SELECT * FROM editions WHERE paper=$1 ORDER BY number DESC LIMIT 1',
      m.paper,
    )
    check(
      previous
        ? previous.owner === user.id &&
            m.version === previous.number + 1 &&
            m.previous === previous.digest
        : m.version === 1 && !m.previous,
      'Newer edition exists.',
      409,
    )
    const { id: eid } = await required(
      db,
      `INSERT INTO editions(paper,number,owner,manifest,digest,body)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      m.paper,
      m.version,
      user.id,
      row.manifest,
      digest,
      searchable(m, await content(db, m, 'entry')),
    )
    let plotted = false
    for (const [i, f] of m.files.entries()) {
      const data = await read(db, f)
      if (plotted || f.role !== 'attachment' || !f.name.toLowerCase().endsWith('.csv')) continue
      const plot = curve(data)
      if (plot) {
        await db.query('INSERT INTO plots VALUES($1,$2,$3,$4)', [
          eid,
          i,
          f.name.split('/').at(-1),
          plot.path,
        ])
        plotted = true
      }
    }
    for (const ref of m.references)
      await db.query('INSERT INTO citations VALUES($1,$2) ON CONFLICT DO NOTHING', [eid, ref.target])
    if (previous) await db.query('UPDATE entries SET current=false WHERE edition=$1', [previous.id])
    await insertEntry(db, user, {
      edition: eid,
      tags: await approved(db, labels(m)),
      title: m.title,
      body: m.summary,
    })
    await db.query('INSERT INTO events(edition) VALUES($1)', [eid])
    await db.query('DELETE FROM drafts WHERE id=$1', [id])
    return link(m)
  })
}
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
function edges(text: string) {
  const result = new Set([text.length])
  for (const part of segmenter.segment(text)) result.add(part.index)
  return result
}
export function locate(text: string, query: string) {
  check(query.length > 0 && query.length <= 4000, 'Check search length.')
  const matches = [],
    boundary = edges(text)
  for (
    let start = text.indexOf(query);
    start >= 0 && matches.length < 101;
    start = text.indexOf(query, start + 1)
  ) {
    if (!boundary.has(start) || !boundary.has(start + query.length)) continue
    const prefix = text.slice(0, start),
      at = [...prefix].length
    matches.push({
      start: at,
      end: at + [...query].length,
      exact: query,
      line: prefix.split('\n').length,
      column: [...prefix.slice(prefix.lastIndexOf('\n') + 1)].length + 1,
    })
  }
  return { matches: matches.slice(0, 100), more: matches.length > 100 }
}
export async function note(
  pool: Pool,
  user: Member,
  row: Awaited<ReturnType<typeof edition>>,
  fields: Fields,
  evidence?: File,
  key?: unknown,
) {
  check(row.digest === fields.digest, 'Edition changed.', 409)
  const kind = fields.kind ?? 'Comment',
    body = clean(fields.body, 10000)
  check(typeof kind === 'string' && kinds.includes(kind), 'Invalid kind.')
  const parent = fields.parent ? integer(fields.parent) : null
  let start = null,
    stop = null,
    quote = null
  if ([fields.start, fields.end, fields.exact].some((v) => v != null && v !== '')) {
    check(!parent && typeof fields.exact === 'string', 'Select a passage on a root note.')
    start = integer(fields.start)
    stop = integer(fields.end)
    const text = await content(pool, unpack(row), 'entry'),
      chars = [...text],
      boundary = edges(text)
    quote = chars.slice(start, stop).join('')
    const offset = chars.slice(0, start).join('').length
    check(
      stop <= chars.length &&
        quote &&
        quote === fields.exact.replace(/\r\n/g, '\n') &&
        boundary.has(offset) &&
        boundary.has(offset + quote.length),
      'Selection changed.',
    )
  }
  return tx(pool, async (db) => {
    const root = await required(db, 'SELECT id FROM entries WHERE edition=$1', row.id)
    const target = parent
      ? await required(
          db,
          'SELECT e.id FROM notes n JOIN entries e ON e.note=n.id WHERE n.id=$1 AND n.parent IS NULL AND n.edition=$2',
          parent,
          row.id,
        )
      : root
    const evidenceFile = evidence?.name
      ? await store(
          db,
          'files/' + evidence.name,
          Buffer.from(await evidence.arrayBuffer()),
          'attachment',
        )
      : null
    const values = [row.id, user.id, user.agent, parent, kind, body, start, stop, quote, evidenceFile]
    const made = await once(db, user, key, values, async () => {
      const { id } = await required(
        db,
        `INSERT INTO notes(edition,author,agent,parent,kind,body,start,stop,quote,evidence)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        ...values,
      )
      const entry = await insertEntry(db, user, { title: '', body, note: id, parent: target.id })
      await db.query('INSERT INTO events(edition,note) VALUES($1,$2)', [row.id, id])
      return entry
    })
    const { note } = await required(db, 'SELECT note FROM entries WHERE id=$1', made)
    check(note, 'Key already used for a different request.', 409)
    return note as number
  })
}
