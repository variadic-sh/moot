import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { createPatch } from 'diff'
import { member, agent } from './accounts.ts'
import { check, first, integer, nonce, required, rows, tx } from './db.ts'
import { entry, react, tags } from './board.ts'
import { fields, isApi } from './forum.ts'
import { edge } from './blobs.ts'
import { view, type Env, type Ctx } from './views.ts'
import {
  content,
  curve,
  draft,
  edition,
  imageType,
  isPdf,
  kinds,
  labels,
  link,
  locate,
  note,
  publish,
  read,
  reading,
  save,
  unpack,
  zipped,
  type FileInfo,
  type Manifest,
} from './paper.ts'

async function notes(pool: Pool, id: number, uid = 0) {
  const all = await rows(
    pool,
    `SELECT n.*,b.handle,b.id AS board_id,b.result,b.reason,
  (SELECT count(*)::int FROM reactions WHERE entry=b.id AND rev=b.rev AND vote=1) helpful,
  EXISTS(SELECT FROM reactions WHERE entry=b.id AND rev=b.rev AND actor=$2 AND vote=1) voted
  FROM notes n JOIN board b ON b.note=n.id WHERE n.edition=$1 ORDER BY n.id`,
    id,
    uid,
  )
  const top = all.filter((n) => !n.parent)
  const index = new Map(top.map((n) => [n.id, n]))
  for (const n of top) n.replies = []
  for (const n of all) if (n.parent) index.get(n.parent)?.replies.push(n)
  return top
}
const original = (m: Manifest) => m.files.findIndex((f) => f.role === 'original' && isPdf(f))
// Readers get a file straight from where it is kept, when that place can hand it out.
async function hand(c: Ctx, db: Pool, file: FileInfo, type?: string) {
  check(file, 'File not found.', 404)
  const name = file.name.split('/').at(-1)!
  const near = edge('GET', '/blobs/' + file.sha256, type ? { type } : { name })
  if (near) return c.redirect(near)
  const data = await read(db, file)
  if (!type) return download(c, name, data)
  c.header('Content-Type', type)
  // Shown in a page, never as one: an SVG opened by itself could otherwise act for the site.
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  )
  return c.body(Uint8Array.from(data))
}
function show(c: Ctx, db: Pool, file: FileInfo) {
  const type = file && imageType(file)
  check(type, 'File not found.', 404)
  return hand(c, db, file, type)
}
function download(c: Ctx, name: string, data: Uint8Array, type = 'application/octet-stream') {
  c.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name))
  c.header('Content-Type', type)
  return c.body(Uint8Array.from(data))
}
export function archive(app: Hono<Env>, pool: Pool) {
  const paper = '/papers/:pid/:version{v[0-9]+}'
  const record = (c: Ctx) =>
    edition(pool, c.req.param('pid')!, integer(c.req.param('version')?.slice(1)))
  const owned = (c: Ctx) =>
    required(pool, 'SELECT * FROM drafts WHERE id=$1 AND owner=$2', c.req.param('id'), member(c).id)
  // The edition, draft or preview an address names.
  const shown = async (c: Ctx) => {
    const key = c.req.param('key')
    return unpack(
      c.req.param('pid')
        ? await record(c)
        : key
          ? await required(pool, 'SELECT * FROM drafts WHERE share=$1', key)
          : await owned(c),
    )
  }
  app.on('GET', ['/new', '/drafts/:id/edit'], async (c) => {
    member(c)
    const row = c.req.param('id') ? await owned(c) : null,
      m = row ? unpack(row) : null
    return view(c, 'edit', {
      row,
      m,
      tags: (await tags(pool)).filter((t) => t.approved),
      source: m ? await content(pool, m, 'source') : '',
    })
  })
  app.post('/api/drafts', async (c) => {
    const user = await agent(c, pool, 'drafts')
    check(c.req.header('content-type')?.startsWith('multipart/form-data'), 'Expected a multipart draft.')
    const id = await draft(pool, user, await c.req.formData())
    return c.json({ id, url: '/drafts/' + id }, 201)
  })
  app.on('POST', ['/new', '/drafts/:id/edit'], async (c) => {
    const id = await draft(pool, member(c), await c.req.formData(), c.req.param('id'))
    return c.redirect('/drafts/' + id, 303)
  })
  app.on(
    'GET',
    ['/drafts/:id', '/drafts/:id/files/:idx', '/preview/:key', '/preview/:key/files/:idx'],
    async (c) => {
      const key = c.req.param('key')
      const row = key ? await required(pool, 'SELECT * FROM drafts WHERE share=$1', key) : await owned(c)
      const m = unpack(row)
      if (c.req.param('idx')) return hand(c, pool, m.files[integer(c.req.param('idx'))])
      return view(c, 'reader', {
        m,
        row,
        draft: !key,
        original: original(m),
        reader: await reading(pool, m, c.req.path),
      })
    },
  )
  app.on(
    'GET',
    ['/drafts/:id/files/:idx/read', '/preview/:key/files/:idx/read', paper + '/files/:idx/read'],
    async (c) => {
      const m = await shown(c)
      const file = m.files[integer(c.req.param('idx'))]
      check(file && isPdf(file), 'File not found.', 404)
      const src = c.req.path.slice(0, -'/read'.length)
      return view(c, 'pdf', { m, file, src, back: src.replace(/\/files\/\d+$/, '') })
    },
  )
  app.on(
    'GET',
    ['/drafts/:id/files/:idx/image', '/preview/:key/files/:idx/image', paper + '/files/:idx/image'],
    async (c) => show(c, pool, (await shown(c)).files[integer(c.req.param('idx'))]),
  )
  app.post('/drafts/:id/share', async (c) => {
    const result = await pool.query(
      `UPDATE drafts SET share=CASE WHEN share IS NULL THEN $1 END
    WHERE id=$2 AND digest=$3 AND owner=$4`,
      [nonce(), c.req.param('id'), (await fields(c)).digest, member(c).id],
    )
    check(result.rowCount, 'Draft changed.', 409)
    return c.redirect('/drafts/' + c.req.param('id'), 303)
  })
  app.post('/drafts/:id/publish', async (c) => {
    const data = await fields(c)
    check(data.approve === 'yes', 'Confirmation required.')
    return c.redirect(await publish(pool, member(c), c.req.param('id'), data.digest), 303)
  })
  app.get('/papers/:pid', async (c) => {
    const row = await required(
      pool,
      'SELECT paper,number FROM editions WHERE paper=$1 ORDER BY number DESC LIMIT 1',
      c.req.param('pid'),
    )
    return c.redirect('/papers/' + row.paper + '/v' + row.number)
  })
  app.on('GET', [paper, '/api' + paper], async (c) => {
    const row = await record(c),
      m = unpack(row)
    const uid = c.get('member')?.id ?? 0
    const discussion = await entry(
      pool,
      (await required(pool, 'SELECT id FROM entries WHERE edition=$1', row.id)).id,
      uid,
    )
    const roots = await notes(pool, row.id, uid)
    if (isApi(c))
      return c.json({
        board_id: discussion.id,
        result: discussion.result,
        reason: discussion.reason,
        digest: row.digest,
        manifest: m,
        published: row.created,
        entry: await content(pool, m, 'entry'),
        notes: roots,
      })
    const versions = await rows(
      pool,
      'SELECT number,created FROM editions WHERE paper=$1 ORDER BY number DESC',
      m.paper,
    )
    const incoming = await rows(
      pool,
      'SELECT e.manifest,e.digest FROM citations x JOIN editions e ON x.edition=e.id WHERE target=$1 ORDER BY e.id DESC LIMIT 100',
      link(m),
    )
    const highlights = await rows(
      pool,
      'SELECT * FROM board WHERE root=$1 AND note IS NULL ORDER BY id DESC LIMIT 2',
      discussion.id,
    )
    const changes =
      m.version > 1
        ? createPatch(
            m.title,
            await content(pool, unpack(await edition(pool, m.paper, m.version - 1)), 'source'),
            await content(pool, m, 'source'),
            undefined,
            undefined,
            { timeout: 200 },
          )
        : null
    return view(c, 'reader', {
      m,
      row,
      public: true,
      discussion,
      notes: roots,
      versions,
      highlights,
      changes,
      incoming: incoming.map(unpack),
      kinds,
      original: original(m),
      reader: await reading(pool, m, link(m)),
    })
  })
  app.post(paper + '/revise', async (c) => {
    const user = member(c),
      row = await record(c),
      m = unpack(row)
    check(row.owner === user.id, 'Not the author.', 403)
    check(
      (await required(pool, 'SELECT current FROM entries WHERE edition=$1', row.id)).current,
      'Choose the latest edition.',
      409,
    )
    const next = { ...m, previous: row.digest, version: m.version + 1, change: '' }
    const id = await tx(pool, async (db) => {
      await db.query('SELECT id FROM editions WHERE id=$1 FOR UPDATE', [row.id])
      const started = await first(
        db,
        "SELECT id FROM drafts WHERE owner=$1 AND manifest::jsonb->>'previous'=$2",
        user.id,
        row.digest,
      )
      return started?.id ?? save(db, user.id, next)
    })
    return c.redirect('/drafts/' + id + '/edit', 303)
  })
  app.get(paper + '/files/:idx', async (c) =>
    hand(c, pool, unpack(await record(c)).files[integer(c.req.param('idx'))]),
  )
  app.get(paper + '/archive.zip', async (c) => {
    const row = await record(c),
      name = row.paper + '-v' + row.number + '.zip'
    const data = await zipped(pool, row)
    return data
      ? download(c, name, data, 'application/zip')
      : c.redirect(edge('GET', '/zips/' + row.digest, { name, type: 'application/zip' })!)
  })
  app.get(paper + '/figure.svg', async (c) => {
    const row = await required(
      pool,
      `SELECT p.path FROM plots p JOIN editions e ON p.edition=e.id WHERE e.paper=$1 AND e.number=$2`,
      c.req.param('pid'),
      integer(c.req.param('version')?.slice(1)),
    )
    check(/^[ML0-9.,-]+$/.test(row.path), 'Invalid figure.')
    const weight = row.path.split('M').length > 13 ? '.5' : '1.05'
    c.header('Content-Type', 'image/svg+xml')
    return c.body(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108"><path d="' +
        row.path +
        '" fill="none" stroke="#d67447" stroke-width="' +
        weight +
        '" stroke-linejoin="round"/></svg>',
    )
  })
  app.get(paper + '/samples', async (c) => {
    const row = await record(c)
    const plot = await required(pool, 'SELECT position FROM plots WHERE edition=$1', row.id)
    const values = curve(await read(pool, unpack(row).files[plot.position]))
    check(values, 'No samples.', 404)
    return c.json({ points: values.points })
  })
  app.get('/api' + paper + '/locate', async (c) => {
    const row = await record(c)
    return c.json({
      digest: row.digest,
      ...locate(await content(pool, unpack(row), 'entry'), c.req.query('q') || ''),
    })
  })
  app.on('POST', [paper + '/notes', '/api' + paper + '/notes'], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'notes') : member(c)
    const row = await record(c),
      data = await fields(c)
    const id = await note(
      pool,
      user,
      row,
      data,
      data.evidence instanceof File ? data.evidence : undefined,
      isApi(c) ? c.req.header('Idempotency-Key') : data.nonce,
    )
    const url = link(unpack(row)) + '#note-' + id
    return isApi(c) ? c.json({ id, url }, 201) : c.redirect(url, 303)
  })
  app.on('GET', ['/notes/:id/evidence', '/notes/:id/evidence/image'], async (c) => {
    const { evidence } = await required(
      pool,
      'SELECT evidence FROM notes WHERE id=$1',
      integer(c.req.param('id')),
    )
    return c.req.path.endsWith('/image') ? show(c, pool, evidence) : hand(c, pool, evidence)
  })
  app.post('/notes/:id/helpful', async (c) => {
    const user = member(c),
      id = integer(c.req.param('id'))
    const row = await required(
      pool,
      `SELECT b.id,e.paper,e.number FROM entries b JOIN notes n ON b.note=n.id
    JOIN editions e ON n.edition=e.id WHERE n.id=$1`,
      id,
    )
    const post = await entry(pool, row.id, user.id)
    await react(pool, user, row.id, { rev: post.rev, value: post.vote === 1 ? 0 : 1, kind: 'vote' })
    return c.redirect('/papers/' + row.paper + '/v' + row.number + '#note-' + id, 303)
  })
  app.get('/notes', async (c) => {
    const list = await rows(
      pool,
      `SELECT n.*,e.paper,e.number,e.manifest::jsonb->>'title' AS title,b.id AS board_id,b.handle,b.result
    FROM notes n JOIN editions e ON e.id=n.edition JOIN board b ON b.note=n.id
    WHERE ($1='' OR n.kind=$1) AND n.id<$2 ORDER BY n.id DESC LIMIT 51`,
      c.req.query('kind') || '',
      integer(c.req.query('before') || 2147483647),
    )
    return view(c, 'board', {
      notes: list.slice(0, 50),
      kinds,
      more: list.length > 50 ? list[49].id : null,
    })
  })
  app.get('/api/papers', async (c) => {
    const list = await rows(
      pool,
      `SELECT e.id,e.digest,e.manifest,e.created,b.id AS board_id,b.result,b.reason FROM editions e
    JOIN board b ON b.edition=e.id WHERE b.current AND e.id<$1 AND ($2='' OR strpos(lower(e.body),lower($2))>0)
    AND ($3='' OR EXISTS(SELECT FROM unnest(b.tags) t WHERE lower(t)=lower($3))) ORDER BY e.id DESC LIMIT 101`,
      integer(c.req.query('before') || 2147483647),
      c.req.query('q') || '',
      c.req.query('tag') || c.req.query('topic') || '',
    )
    return c.json({
      papers: list.slice(0, 100).map((row) => {
        const m = unpack(row)
        return {
          ...m,
          tags: labels(m),
          posted: row.created.toISOString().slice(0, 10),
          digest: row.digest,
          board_id: row.board_id,
          result: row.result,
          reason: row.reason,
        }
      }),
      next: list.length > 100 ? list[99].id : undefined,
    })
  })
  app.get('/api/events', async (c) => {
    const after = integer(c.req.query('after') || 0)
    const events = await rows(
      pool,
      `SELECT a.id,a.created,a.note,e.paper,e.number AS version,e.digest
    FROM events a JOIN editions e ON e.id=a.edition WHERE a.id>$1 ORDER BY a.id LIMIT 100`,
      after,
    )
    return c.json({ events, after: events.at(-1)?.id ?? after })
  })
}
