import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { unzip, zip, type AsyncUnzipOptions, type AsyncZipOptions, type Unzipped } from 'fflate'
import type { Pool, PoolClient } from 'pg'
import type { Fields, Member } from './entries.ts'
import { here, insertEntry, list, once, revise, wrote } from './entries.ts'
import { opened } from './boards.ts'
import { bucketEnabled, deleteFiles, edge, getBlob, putBlob } from './blobs.ts'
import { allowance, room } from './limits.ts'
import { meant } from './names.ts'
import { taken } from './records.ts'
import type { Account } from './reputation.ts'
import { picture, render, type Picture } from './reading.ts'
import { escape } from './tex.ts'
import { HTTPException } from 'hono/http-exception'
import { check, clean, first, hash, integer, nonce, required, rows, tx, type DB } from './db.ts'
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
const most = 100
export type FileInfo = { name: string; role: string; bytes: number; sha256: string }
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
  boards?: string[]
  // What schemas 2 and 1 had in place of boards.
  tags?: string[]
  topic?: string
  files: FileInfo[]
  origin?: string
}
export type RecordRow = { manifest: string; digest: string }
export const link = (m: Manifest) => '/papers/' + m.paper + '/v' + m.version
export const labels = (m: Manifest) => m.boards ?? m.tags ?? (m.topic ? [m.topic] : [])
export const isPdf = (file: { name: string }) => /\.pdf$/i.test(file.name)
const images: Record<string, string> = { jpg: 'jpeg', svg: 'svg+xml' }
export const imageType = ({ name }: { name: string }) => {
  const kind = /\.(png|jpe?g|gif|webp|avif|svg)$/i.exec(name)?.[1].toLowerCase()
  return kind && 'image/' + (images[kind] ?? kind)
}
export function unpack(row: { manifest?: string; digest?: string }) {
  check(row.manifest && row.digest, 'Missing edition.', 409)
  check(hash(row.manifest) === row.digest, 'Manifest verification failed.', 409)
  return JSON.parse(row.manifest) as Manifest
}
export async function edition(db: DB, paper: string, version: number) {
  const row = await getEdition.run(db, { paper, version })
  check(row, 'Edition not found.', 404)
  here(row.reason, row.removed)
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
type Upload = { info: FileInfo; data: Buffer }
export function upload(name: string, data: Buffer, role: string): Upload {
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
    data.length ? `Rename the file ${name}. Moot cannot keep that name.` : `The file ${name} is empty.`,
  )
  return { info: { name, bytes: data.length, sha256: hash(data), role }, data }
}
// Those of some files that no edition, draft, or comment uses.
const unused = async (db: DB, files: string[]) =>
  (
    await rows<{ hash: string }>(
      db,
      `SELECT DISTINCT hash FROM unnest($1::text[]) hash CROSS JOIN LATERAL jsonb_build_array(jsonb_build_object('sha256',hash)) f
 WHERE NOT EXISTS(SELECT FROM editions WHERE manifest::jsonb->'files' @> f)
 AND NOT EXISTS(SELECT FROM drafts WHERE manifest::jsonb->'files' @> f)
 AND NOT EXISTS(SELECT FROM entries WHERE evidence IS NOT NULL AND evidence->>'sha256'=hash)`,
      files,
    )
  ).map((r) => r.hash)
// Saves a draft or a comment with the files it names. They are kept last, so an upload that is refused leaves nothing behind.
export async function store<T>(db: DB, user: Account, files: Upload[], record: () => Promise<T>) {
  // One at a time for each account, so that several at once don't pass a limit together.
  await db.query('SELECT pg_advisory_xact_lock(74125,$1)', [user.id])
  // So that a file being erased for one record is not one being saved for another.
  await db.query('SELECT pg_advisory_xact_lock_shared(74124)')
  const fresh = new Set(
    await unused(
      db,
      files.map((f) => f.info.sha256),
    ),
  )
  const bytes = files.reduce((a, { info }) => a + (fresh.delete(info.sha256) ? info.bytes : 0), 0)
  if (bytes) await db.query('INSERT INTO uploads VALUES($1,$2)', [user.id, bytes])
  const saved = await record()
  await room(db, user)
  for (const { info, data } of files)
    if (bucketEnabled()) await putBlob(info.sha256, data)
    else await db.query('INSERT INTO blobs VALUES($1,$2) ON CONFLICT DO NOTHING', [info.sha256, data])
  return saved
}
// Erases files that no edition, draft, or comment uses any more, and the zips of editions that are gone.
export async function forget(db: DB, files: string[], digests: string[] = []) {
  await db.query('SELECT pg_advisory_xact_lock(74124)')
  const hashes = await unused(db, files)
  if (bucketEnabled())
    await deleteFiles([...hashes.map((h) => 'blobs/' + h), ...digests.map((d) => 'zips/' + d)])
  await db.query('DELETE FROM blobs WHERE hash=ANY($1)', [hashes])
}
// Erases what a draft had, once it is deleted or has other files.
async function discard(db: DB, m: Manifest) {
  await db.query("SELECT set_config('openken.erasing','on',true)")
  await forget(
    db,
    m.files.map((f) => f.sha256),
  )
}
export async function dropDraft(pool: Pool, owner: number, id: string) {
  await tx(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(74125,$1)', [owner])
    const row = await first(
      db,
      'DELETE FROM drafts WHERE id=$1 AND owner=$2 RETURNING manifest,digest',
      ...[id, owner],
    )
    check(row, 'Draft not found.', 404)
    await discard(db, unpack(row))
  })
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
// The reading copy names its figures and links by file, so that they work in a downloaded edition
// too. Here they come from the page's own address.
export async function reading(db: DB, m: Manifest, base: string) {
  const places = new Map(m.files.map((f, i) => [f.name.split('/').map(encodeURIComponent).join('/'), i]))
  return (await content(db, m, 'reader')).replace(/<(img src|a href)="([^"]*)"/g, (all, tag, name) => {
    const i = places.get(name)
    if (i === undefined) return all
    return `<${tag}="${base}/files/${i}${tag === 'img src' ? '/image' : isPdf(m.files[i]) ? '/read' : ''}"`
  })
}
// A zip is made when it is first asked for, and kept a while where files are kept.
export async function zipped(db: DB, row: RecordRow & { created: Date | string }) {
  const path = '/zips/' + row.digest,
    at = edge('GET', path)
  if (at && (await fetch(at, { method: 'HEAD' })).ok) return null
  const data = await bundle(db, row),
    to = edge('PUT', path, { sha256: hash(data) })
  if (!to) return data
  const saved = await fetch(to, { method: 'PUT', body: Buffer.from(data) })
  return saved.ok ? null : data
}
const compress = promisify<Record<string, Uint8Array>, AsyncZipOptions, Uint8Array>(zip)
let turn: Promise<unknown> = Promise.resolve()
// Off the main thread, and one at a time, so a large edition holds up no other page.
function bundle(db: DB, row: RecordRow & { created: Date | string }) {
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
    check(
      false,
      'The text of that file could not be read. Paste it into the text box, and keep the file beside it.',
    )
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
      'UPDATE drafts SET manifest=$1,digest=$2,share=null,updated=now() WHERE id=$3 AND owner=$4 AND digest=$5',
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
// The draft of an edition that its author started already. There is one at a time, so that nobody writes over the first with a
// second.
export async function begun(db: PoolClient, owner: number, m: Manifest, refuse = true) {
  await db.query('SELECT FROM editions WHERE digest=$1 FOR UPDATE', [m.previous])
  const draft = await first(
    db,
    "SELECT id FROM drafts WHERE owner=$1 AND manifest::jsonb->>'previous'=$2",
    ...[owner, m.previous],
  )
  check(
    !draft || !refuse,
    `You already started edition ${m.version}, as draft ${draft?.id}. Change that one instead.`,
    409,
  )
  return draft
}
// What a line of the references points to, wherever in the line that is, and how to name it when the line says nothing
// else. An address on this site is kept as a path, so that the paper it names knows it is cited.
const local = /^\/papers\/[a-f0-9]{16}\/v[1-9]\d*$/
const identifiers: [RegExp, (found: string) => { target: string; label: string }][] = [
  [
    /https?:\/\/[^\s<>"]+/i,
    (url) => {
      check(URL.canParse(url), 'Check the address ' + url)
      const { origin, pathname } = new URL(url)
      const here = origin === new URL(process.env.BETTER_AUTH_URL!).origin && local.test(pathname)
      return { target: here ? pathname : url, label: url }
    },
  ],
  [/\/papers\/[a-f0-9]{16}\/v[1-9]\d*/, (path) => ({ target: path, label: path })],
  [
    /(?:\bdoi:\s*)?\b10\.\d{4,9}\/[^\s<>"]+/i,
    (text) => {
      const doi = text.replace(/^doi:\s*/i, '')
      return { target: 'https://doi.org/' + encodeURI(doi), label: 'doi:' + doi }
    },
  ],
  [
    /\barxiv:\s*(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?/i,
    (text) => {
      const id = text.replace(/^arxiv:\s*/i, '')
      return { target: 'https://arxiv.org/abs/' + id, label: 'arXiv:' + id }
    },
  ],
  // The names that every other part of the site takes. A line has to start with one, or a number in a title could be it.
  [
    /^(?:\d\d(?:0[1-9]|1[0-2])\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?(?=[\s.,;:]|$)/,
    (id) => ({ target: 'https://arxiv.org/abs/' + id, label: 'arXiv:' + id }),
  ],
  [
    /^[a-f0-9]{16}\/v[1-9]\d*(?=[\s.,;:]|$)/,
    (id) => ({ target: '/papers/' + id, label: '/papers/' + id }),
  ],
]
// The paper here that a reference is to, by its own ID or by the name it has elsewhere.
export const cited = (target: string) => (local.test(target) ? target.split('/')[2] : meant(target))
// Works that out for the references saved before it was kept with them.
export async function nameCitations(pool: Pool) {
  const unnamed = await rows(pool, 'SELECT DISTINCT target FROM citations WHERE paper IS NULL')
  const found = unnamed.flatMap(({ target }) => {
    const paper = cited(target)
    return paper ? [{ target, paper }] : []
  })
  if (!found.length) return
  await tx(pool, async (db) => {
    await db.query("SELECT set_config('openken.erasing','on',true)")
    await db.query(
      `UPDATE citations c SET paper=n.paper FROM unnest($1::text[],$2::text[]) AS n(target,paper)
 WHERE c.target=n.target AND c.paper IS NULL`,
      [found.map((f) => f.target), found.map((f) => f.paper)],
    )
  })
}
export function references(input: string) {
  return (
    input
      .split('\n')
      // The page numbers them itself.
      .map((line) => line.replace(/^\s*(?:\[\d+\]|\d{1,3}\.)\s+/, '').trim())
      .filter(Boolean)
      .map((line) => {
        for (const [pattern, point] of identifiers) {
          // The punctuation that ends a citation is not part of what it cites.
          const text = pattern.exec(line)?.[0].replace(/[.,;:]+$/, '')
          if (!text) continue
          const found = text.includes('(') ? text : text.replace(/\)$/, '')
          const { target, label } = point(found)
          const rest = line
            .replace(found, '')
            .replace(/\(\s*\)|\[\s*\]/, '')
            .replace(/\s+/g, ' ')
            .replace(/^\s*[.,;:]\s|\s[.,;:]+$/g, '')
            .trim()
          return { target, label: /[\p{L}\d]/u.test(rest) ? rest : label }
        }
        return { target: '', label: line }
      })
  )
}
export const listed = (refs: Manifest['references']) =>
  refs.map(({ target, label }) => (label === target ? label : (target + ' ' + label).trim())).join('\n')
function uploads(data: FormData, field: string) {
  return data.getAll(field).filter((f): f is File => typeof f !== 'string' && !!f.name)
}
// What a computer adds to a folder by itself.
const litter = /(^|\/)(\.DS_Store|Thumbs\.db|\._[^/]*)$|(^|\/)(__MACOSX|\.git)\//
const inflate = promisify<Uint8Array, AsyncUnzipOptions, Unzipped>(unzip)
async function unpacked(file: File) {
  let size = 0
  const found = await inflate(new Uint8Array(await file.arrayBuffer()), {
    filter({ name, originalSize }) {
      if (name.endsWith('/') || litter.test(name)) return false
      size += originalSize
      check(size <= limit, 'The files in that zip come to more than 48 MB.', 413)
      return true
    },
  }).catch((e) => {
    if (e instanceof HTTPException) throw e
    check(false, 'That zip could not be opened.')
  })
  const names = Object.keys(found),
    top = names[0]?.split('/')[0] + '/'
  // A zip of one folder is that folder.
  const cut = names.every((name) => name.startsWith(top)) ? top.length : 0
  return names.map((name) => new File([Buffer.from(found[name])], name.slice(cut)))
}
const headline = (source: string) =>
  source
    .split('\n')[0]
    .replace(/^[# ]+/, '')
    .slice(0, 180)
// The file in a folder that is the paper: the one someone named, or README.md, or the only one that could be. What is deeper in
// the folder counts only when nothing at its top does. Files that go with a paper need not have one.
function principal(folder: File[], named: unknown, page: boolean, some: boolean) {
  if (named) {
    const found = folder.find((f) => f.name === String(named).replace(/^\.\//, ''))
    check(found && readable.test(found.name), `${named} is not a PDF, Markdown, or text file in there.`)
    return found
  }
  const all = folder.filter((f) => readable.test(f.name)),
    top = all.filter((f) => !f.name.includes('/')),
    readme = top.find((f) => /^readme\.md$/i.test(f.name)),
    could = readme ? [readme] : top.length ? top : all
  check(could.length || some, 'There is no PDF, Markdown, or text file in there to read as the paper.')
  check(
    could.length < 2,
    page
      ? 'Several files there could be the paper. Name the one that is README.md.'
      : `Several files there could be the paper: ${could.map((f) => f.name).join(', ')}. Say which one with the paper option.`,
  )
  return could.at(0)
}
const readable = /\.(pdf|md|txt)$/i
export async function draft(
  pool: Pool,
  user: Member,
  data: FormData,
  id?: string,
  extra: { origin?: string } = {},
  // An agent sends only what it changes, where the page sends everything. It starts an edition from the one before.
  agent?: { before?: Manifest },
) {
  const row = id
    ? await required(pool, 'SELECT manifest,digest FROM drafts WHERE owner=$1 AND id=$2', user.id, id)
    : null
  if (row) check(data.get('digest') === row.digest, 'Draft changed.', 409)
  const prior = row ? unpack(row) : (agent?.before ?? null)
  let folder = uploads(data, 'folder'),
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
  if (originals.length === 1 && /\.zip$/i.test(originals[0].name)) {
    check(!folder.length, 'Choose a folder or a zip.')
    folder = await unpacked(originals[0])
    check(folder.length, 'That zip is empty.')
    originals = []
  }
  folder = folder.filter((f) => f.size && !litter.test(f.name))
  // Whether these files are the whole paper, and not only what is new in it.
  const whole = data.has('whole')
  if (folder.length) {
    check(!originals.length, 'Choose a folder or an entry file.')
    const entry = principal(folder, data.get('paper'), !agent, !!prior && !whole)
    if (entry) originals.push(entry)
    attached.push(...folder.filter((f) => f !== entry))
  }
  check(originals.length <= 1, 'Choose one entry document.')
  const original = originals.at(0)
  // A new file takes the place of the one that had its name.
  const gone = new Set(
    [...data.getAll('remove').map(String), ...attached.map((f) => 'files/' + f.name)].map((name) =>
      name.toLowerCase(),
    ),
  )
  const keep =
    prior?.files.filter(
      (f) =>
        (f.role === 'attachment' ? !whole : f.role === 'original' && !original) &&
        !gone.has(f.name.toLowerCase()),
    ) ?? []
  check(
    keep.filter((f) => f.role === 'attachment').length + attached.length <= most,
    `At most ${most} supporting files. Put the rest in a zip among them.`,
  )
  check(
    keep.reduce((a, f) => a + f.bytes, 0) +
      [...attached, ...originals].reduce((a, f) => a + f.size, 0) <=
      limit,
    '48 MB maximum.',
    413,
  )
  const bytes = original ? Buffer.from(await original.arrayBuffer()) : undefined
  const raw = data.get('source') || '',
    was = agent && prior ? await content(pool, prior, 'source') : ''
  const source = clean(
    bytes && (!raw || data.has('extract')) ? await extract(bytes) : raw || was,
    500000,
  )
  // An agent sends only what is new, and what it leaves out stays as the draft had it.
  const field = (key: 'title' | 'byline' | 'summary' | 'license' | 'change') =>
    data.get(key) || (agent && !data.has(key) && prior?.[key]) || ''
  const own = new Map<string, Picture | undefined>()
  // Only what the reading copy names is opened.
  const named = (name: string) =>
    source.includes(posix.basename(name)) || source.includes(encodeURI(posix.basename(name)))
  const drawn = (f: { name: string }) => imageType(f) && named(f.name)
  for (const f of attached)
    own.set('files/' + f.name, drawn(f) ? picture(Buffer.from(await f.arrayBuffer())) : undefined)
  for (const f of keep)
    if (f.role === 'attachment') own.set(f.name, drawn(f) ? picture(await read(pool, f)) : undefined)
  const home = (original?.name ?? keep.find((f) => f.role === 'original')?.name.slice(9) ?? '').replace(
    /[^/]*$/,
    '',
  )
  const { entry, html } = render(source, own, home)
  // A title that came from the first line changes with it.
  const called = field('title')
  const title = clean((called !== headline(was) && called) || headline(source), 220)
  const byline = clean(field('byline') || user.name || user.handle, 300),
    summary = clean(field('summary'), 1200, true),
    change = clean(field('change'), 1000, true),
    chosen = data.getAll('boards')
  check(!prior || prior.version === 1 || change, 'Say what changed in this edition.')
  const saved = await tx(pool, async (db) => {
    if (prior && !row) await begun(db, user.id, prior)
    const m: Manifest = {
      schema: 3,
      paper: prior?.paper ?? nonce(8),
      version: prior?.version ?? 1,
      previous: prior?.previous ?? null,
      title,
      byline,
      summary,
      boards: await opened(db, chosen.length || !agent || !prior ? chosen : labels(prior)),
      license: clean(field('license') || 'CC BY 4.0', 140),
      change,
      references:
        agent && prior && !data.has('refs')
          ? prior.references
          : references(clean(data.get('refs') || '', 12000, true)),
      origin: keep.some((f) => f.role === 'original') ? prior?.origin : undefined,
      ...extra,
      files: [],
    }
    const reader =
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
      escape(title) +
      '</title><style>body{max-width:38em;margin:5% auto;padding:0 6%;font:20px/1.55 Georgia,serif;overflow-wrap:anywhere}pre,table,.wide{display:block;overflow:auto}figure{margin:1.5em 0}img{max-width:100%;height:auto}mtable{display:inline-table}</style><body><header><h1>' +
      escape(title) +
      '</h1><p>' +
      escape(byline) +
      ' / v' +
      m.version +
      '</p><p>' +
      escape(summary) +
      '</p></header><main>' +
      // A title that is also the text's first heading is not shown twice.
      (entry.trim().split('\n')[0] === title ? html.replace(/^\s*<h1/, '<h1 hidden') : html) +
      '</main></body></html>'
    const written = [
        upload('source.md', Buffer.from(source), 'source'),
        upload('entry.txt', Buffer.from(entry), 'entry'),
        upload('reader.html', Buffer.from(reader), 'reader'),
      ],
      sent = bytes ? [upload('original/' + original!.name, bytes, 'original')] : []
    for (const file of attached)
      sent.push(upload('files/' + file.name, Buffer.from(await file.arrayBuffer()), 'attachment'))
    m.files = [...written.map((f) => f.info), ...keep, ...sent.map((f) => f.info)]
    check(
      new Set(m.files.map((f) => f.name.toLowerCase())).size === m.files.length,
      'Duplicate filename.',
    )
    return store(db, user, [...written, ...sent], () => save(db, user.id, m, id, row?.digest))
  })
  // Only once the change is safe, because a file that is erased does not come back.
  if (row)
    await tx(pool, (db) => discard(db, prior!)).catch((e) => console.error('Erase', id, e.message))
  return saved
}
export function searchable(m: Manifest, text: string) {
  return [m.title, m.byline, ...labels(m), m.summary, ...m.files.map((f) => f.name), text].join('\n')
}
// What a list shows of a paper with no abstract: how its text begins, without headings or figures, cut between words and
// outside any formula.
export function opening(source: string, title: string) {
  const words = source.replace(/^(#{1,6}\s|!\[).*$/gm, '')
  let line = words.trim() && render(words).entry.replace(/\s+/g, ' ').trim()
  if (line.startsWith(title)) line = line.slice(title.length).trim()
  if (line.length <= 280) return line
  let end = line.lastIndexOf(' ', 280)
  while (end > 0 && line.slice(0, end).split('$').length % 2 === 0) end = line.lastIndexOf(' ', end - 1)
  return end > 0 ? line.slice(0, end) + '…' : ''
}
export async function publish(pool: Pool, user: Member, id: string, digest: unknown) {
  return tx(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(74125,$1)', [user.id])
    const row = await required(
      db,
      'SELECT * FROM drafts WHERE owner=$1 AND id=$2 FOR UPDATE',
      user.id,
      id,
    )
    check(digest === row.digest, 'Draft changed.', 409)
    const m = unpack(row)
    check(m.version === 1 || m.change, 'Say what changed in this edition.')
    check(user.name, 'Add your real name in Settings before you publish.', 403)
    check(m.byline !== user.handle, 'Give the authors’ full names first.')
    const boards = await opened(db, labels(m))
    check(boards.length, 'Choose at least one board.')
    const { papers } = await allowance(db, user)
    check(
      m.version > 1 || papers.used < papers.most,
      `You have published ${papers.used} papers in the last 30 days, which is your limit for now. See /about#limits.`,
      429,
    )
    const previous = await first(
      db,
      'SELECT * FROM editions WHERE paper=$1 ORDER BY number DESC LIMIT 1',
      m.paper,
    )
    const thread =
      previous &&
      (await required(db, 'SELECT id,rev FROM entries WHERE paper=$1 FOR NO KEY UPDATE', m.paper))
    if (previous) await edition(db, m.paper, previous.number)
    check(
      previous
        ? (await wrote(db, thread!.id, user.id)) &&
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
    for (const { target } of m.references.filter((r) => r.target))
      await db.query('INSERT INTO citations VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
        eid,
        target,
        cited(target),
      ])
    const shown = {
      edition: eid,
      title: m.title,
      body: m.summary || opening(await content(db, m, 'source'), m.title),
    }
    if (thread) await revise(db, user, { id: thread.id, rev: thread.rev }, shown)
    await list(db, thread?.id ?? (await insertEntry(db, user, { ...shown, paper: m.paper })), boards)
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
// A comment on an edition, or on a paper that came out elsewhere, by its name.
export async function comment(
  pool: Pool,
  user: Member,
  row: Awaited<ReturnType<typeof edition>> | string,
  fields: Fields,
  evidence?: File,
  key?: unknown,
) {
  const kind = fields.kind || 'Comment',
    body = clean(fields.body, 10000)
  check(typeof kind === 'string' && kinds.includes(kind), 'Unknown kind of comment.')
  let start = null,
    stop = null,
    quote = null
  if (typeof row === 'string') {
    // The text of a paper that came out elsewhere is not here to check a passage against.
    if (fields.exact) quote = clean(fields.exact, 4000)
  } else if ([fields.start, fields.end, fields.exact].some((v) => v != null && v !== '')) {
    check(typeof fields.exact === 'string', 'Send start, end, and exact together.')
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
      'That passage is not in this edition.',
    )
  }
  return tx(pool, async (db) => {
    const root =
      typeof row === 'string'
        ? await taken(db, row)
        : ((await required(db, 'SELECT id FROM entries WHERE paper=$1', row.paper)).id as number)
    const parent = fields.parent ? integer(fields.parent) : root
    if (parent !== root)
      await required(
        db,
        'SELECT FROM entries WHERE id=$1 AND root=$2 AND NOT EXISTS(SELECT FROM removals WHERE entry=$1)',
        ...[parent, root],
      )
    const file = evidence?.name
      ? upload('files/' + evidence.name, Buffer.from(await evidence.arrayBuffer()), 'attachment')
      : null
    const made = {
      edition: typeof row === 'string' ? null : row.id!,
      root,
      parent,
      kind,
      body,
      start,
      stop,
      quote,
      evidence: file && file.info,
    }
    const write = () => insertEntry(db, user, { ...made, title: '' })
    return once(db, user, key, made, () => (file ? store(db, user, [file], write) : write()))
  })
}
