import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { agent } from './tokens.ts'
import { check, clean, first, integer, nonce, required, rows, tx } from './db.ts'
import { boards, chosen, grouped } from './boards.ts'
import { coauthors } from './coauthors.ts'
import { citations } from './citations.ts'
import { compare, words } from './compare.ts'
import { activity, comments, paperEntry, remarked, review, vote, vouch, type Member } from './entries.ts'
import { answered, cast, doing, fields, history, isApi, said } from './forum.ts'
import { edge } from './blobs.ts'
import { download, hand, show } from './files.ts'
import { catalogued } from './library.ts'
import { often } from './limits.ts'
import { asked, everywhere, listing, papers, type Listed } from './listing.ts'
import { recorded } from './records.ts'
import { citing } from './page.ts'
import { view, type Env, type Ctx } from './views.ts'
import {
  begun,
  comment,
  content,
  curve,
  draft,
  edition,
  isPdf,
  labels,
  link,
  listed,
  locate,
  publish,
  read,
  reading,
  save,
  unpack,
  zipped,
  type Manifest,
} from './paper.ts'

type Thread = Awaited<ReturnType<typeof paperEntry>>
// How the API writes a paper.
function described(m: Manifest, row: { digest?: string; created?: Date | string }, post: Thread) {
  return {
    paper: m.paper,
    version: m.version,
    title: m.title,
    authors: m.byline,
    summary: m.summary,
    boards: labels(m),
    license: m.license,
    published: row.created,
    publisher: post.handle,
    agent: post.agent,
    votes: post.points,
    vouches: post.backers,
    comments: post.replies,
    result: { 1: 'supported', '-1': 'overturned' }[String(post.result)] ?? null,
    reason: post.reason,
    withdrawn: post.withdrawn && {
      reason: post.withdrawn,
      date: new Date(post.withdrew!).toISOString().slice(0, 10),
    },
    change: m.change || null,
    files: m.files,
    references: m.references,
    digest: row.digest,
  }
}
const latest = async (pool: Pool, paper: string) =>
  (
    await required(
      pool,
      'SELECT max(number) AS number FROM editions WHERE paper=$1 HAVING count(*)>0',
      paper,
    )
  ).number as number
const original = (m: Manifest) => m.files.findIndex((f) => f.role === 'original' && isPdf(f))
export function archive(app: Hono<Env>, pool: Pool) {
  const paper = '/papers/:pid{[a-f0-9]{16}}/:version{v[0-9]+}'
  const record = (c: Ctx) =>
    edition(pool, c.req.param('pid')!, integer(c.req.param('version')?.slice(1)))
  // The edition an address names, or the last one.
  const newest = async (c: Ctx) =>
    c.req.param('version')
      ? record(c)
      : edition(pool, c.req.param('pid')!, await latest(pool, c.req.param('pid')!))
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
    const all = grouped(await boards(pool)),
      asked = c.req.query('board')
    return view(c, 'edit', {
      row,
      m,
      groups: all,
      chosen: m
        ? labels(m)
        : all.flatMap((g) => g.boards.filter((b) => b.slug === asked).map((b) => b.name)),
      refs: m ? listed(m.references) : '',
      source: m ? await content(pool, m, 'source') : '',
    })
  })
  const drafted = (row: { id: string; digest: string }) => ({
    id: row.id,
    digest: row.digest,
    url: '/drafts/' + row.id,
  })
  // What starts the next edition: a copy of the last one, which only an author may change.
  const upcoming = async (user: Member, row: Awaited<ReturnType<typeof edition>>) => {
    check((await paperEntry(pool, row.paper!, user.id)).mine, 'Not the author.', 403)
    const m = unpack(row)
    return { ...m, previous: row.digest!, version: m.version + 1, change: '' }
  }
  app.get('/api/drafts', async (c) => {
    const user = await agent(c, pool, 'draft')
    const list = await rows(pool, 'SELECT * FROM drafts WHERE owner=$1 ORDER BY updated DESC', user.id)
    return c.json({
      drafts: list.map((row) => {
        const { paper, version, title } = unpack(row)
        return { ...drafted(row as never), paper, version, title, updated: row.updated }
      }),
    })
  })
  app.get('/api/drafts/:id', async (c) => {
    const user = await agent(c, pool, 'draft'),
      row = await required(
        pool,
        'SELECT * FROM drafts WHERE id=$1 AND owner=$2',
        c.req.param('id'),
        user.id,
      ),
      { schema, previous, byline, ...m } = unpack(row)
    return c.json({
      ...drafted(row as never),
      ...m,
      authors: byline,
      text: await content(pool, unpack(row), 'source'),
    })
  })
  app.on('POST', ['/api/drafts', '/api/drafts/:id'], async (c) => {
    const user = await agent(c, pool, 'draft')
    check(
      c.req.header('content-type')?.startsWith('multipart/form-data'),
      'Send the draft as a multipart form.',
    )
    await often(pool, user, 'draft')
    const data = await c.req.formData(),
      named = data.get('revises')
    let before
    if (named && !c.req.param('id')) {
      const [, pid, version] = /^([a-f0-9]{16})(?:\/v(\d+))?$/.exec(String(named)) ?? []
      check(pid, 'Name a paper of yours to start its next edition.')
      const last = await latest(pool, pid)
      check(!version || +version === last, `The newest edition is ${last}. Read that one first.`, 409)
      before = await upcoming(user, await edition(pool, pid, last))
    }
    const id = await draft(pool, user, data, c.req.param('id'), {}, { before })
    const row = await required(pool, 'SELECT id,digest FROM drafts WHERE id=$1', id)
    return c.json(drafted(row as never), 201)
  })
  app.post('/api/drafts/:id/publish', async (c) => {
    const user = await agent(c, pool, 'publish')
    const { digest } = await fields(c),
      url = await publish(pool, user, c.req.param('id'), digest),
      [, , paper, edition] = url.split('/')
    return c.json({ paper, version: Number(edition.slice(1)), digest, url }, 201)
  })
  app.on('POST', ['/new', '/drafts/:id/edit'], async (c) => {
    const user = member(c)
    await often(pool, user, 'draft')
    const id = await draft(pool, user, await c.req.formData(), c.req.param('id'))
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
    const data = await fields(c),
      user = member(c)
    check(data.approve === 'yes', 'Confirm that you may publish these files.')
    if (!user.name && data.name) {
      user.name = clean(data.name, 120)
      await pool.query('UPDATE members SET name=$1 WHERE id=$2', [user.name, user.id])
    }
    return c.redirect(await publish(pool, user, c.req.param('id'), data.digest), 303)
  })
  app.get('/papers/:pid{[a-f0-9]{16}}', async (c) => {
    const pid = c.req.param('pid')
    return c.redirect('/papers/' + pid + '/v' + (await latest(pool, pid)))
  })
  // The API's address for a paper is its newest edition.
  app.on('GET', [paper, '/api' + paper, '/api/papers/:pid{[a-f0-9]{16}}'], async (c) => {
    const row = await newest(c),
      m = unpack(row)
    const uid = c.get('member')?.id ?? 0
    const discussion = await paperEntry(pool, m.paper, uid)
    // An earlier edition has a decision and vouches of its own.
    if (row.number !== discussion.rev) {
      const own = await required(
        pool,
        `SELECT (SELECT count(*)::int FROM reactions WHERE entry=$1 AND rev=$2 AND vouch=1) AS backers,
  coalesce(max(result),0) AS result,max(reason) AS reason,(SELECT reason FROM withdrawals WHERE entry=$1 AND rev=$2) AS withdrawn,
  (SELECT created FROM withdrawals WHERE entry=$1 AND rev=$2) AS withdrew FROM decisions WHERE entry=$1 AND rev=$2`,
        ...[discussion.id, row.number],
      )
      Object.assign(discussion, own)
    }
    const versions = await rows(
      pool,
      'SELECT number,created,digest FROM editions WHERE paper=$1 ORDER BY number DESC',
      m.paper,
    )
    const invited = await coauthors(pool, discussion.id),
      joined = invited.filter((p) => p.joined)
    if (isApi(c))
      return c.json({
        ...described(m, row, discussion),
        coauthors: joined.map(({ handle, name, orcid }) => ({ handle, name, orcid })),
        editions: versions.map((v) => ({ version: v.number, published: v.created, digest: v.digest })),
        text: await content(pool, m, 'entry'),
      })
    const page = await comments(pool, discussion.id, integer(c.req.query('after') || 0), uid)
    const publisher = await required(
      pool,
      'SELECT id,handle,name,orcid FROM members WHERE id=$1',
      row.owner,
    )
    return view(c, 'reader', {
      m,
      row,
      public: true,
      cite: citing(m, row.created!),
      discussion,
      comments: page.comments,
      more: page.next,
      after: c.req.query('after'),
      versions,
      publisher,
      first: discussion.author === uid,
      invited,
      // The account that first published it, unless this edition is theirs too, and everyone who joined.
      others: [{ id: discussion.author, handle: discussion.handle }, ...joined].filter(
        (p) => p.id !== publisher.id,
      ),
      invitation_open: invited.some((p) => p.id === uid && !p.joined && !p.declined),
      original: original(m),
      reader: await reading(pool, m, link(m)),
    })
  })
  app.on(
    'GET',
    [paper + '/citations', '/api' + paper + '/citations', '/api/papers/:pid{[a-f0-9]{16}}/citations'],
    async (c) => {
      const row = await newest(c),
        m = unpack(row)
      return citations(
        c,
        pool,
        {
          key: m.paper + '/v' + m.version,
          paper: m.paper,
          created: new Date(row.created!),
          references: m.references,
        },
        { title: m.title, at: link(m) },
        isApi(c),
      )
    },
  )
  app.get(paper + '/changes', async (c) => {
    const m = unpack(await record(c)),
      since = integer(c.req.query('since') || m.version - 1)
    check(since > 0 && since < m.version, 'Choose an earlier edition.', 404)
    const old = unpack(await edition(pool, m.paper, since))
    const about = [
      ['Title', old.title, m.title],
      ['Authors', old.byline, m.byline],
      ['Abstract', old.summary, m.summary],
      ['Boards', labels(old).join(', '), labels(m).join(', ')],
      ['License', old.license, m.license],
      ['References', listed(old.references), listed(m.references)],
    ].filter(([, before, after]) => before !== after)
    // The copies made from the text change with it, and say nothing more.
    const own = (paper: Manifest) =>
      new Map(
        paper.files
          .filter((f) => f.role === 'attachment' || f.role === 'original')
          .map((f) => [f.name.replace(/^(files|original)\//, ''), f.sha256]),
      )
    const [before, after] = [own(old), own(m)]
    const files = [...new Set([...before.keys(), ...after.keys()])]
      .map((name) => ({
        name,
        what: !before.has(name)
          ? 'Added'
          : !after.has(name)
            ? 'Taken out'
            : before.get(name) === after.get(name)
              ? ''
              : 'Changed',
      }))
      .filter((f) => f.what)
    return view(c, 'changes', {
      m,
      since,
      about: about.map(([name, before, after]) => [name, words(before, after)]),
      files,
      text: compare(await content(pool, old, 'source'), await content(pool, m, 'source')),
    })
  })
  app.post(paper + '/withdraw', async (c) => {
    const user = member(c),
      row = await record(c),
      reason = clean((await fields(c)).reason, 1000)
    check((await paperEntry(pool, row.paper!, user.id)).mine, 'Not the author.', 403)
    await tx(pool, async (db) => {
      const post = await required(
        db,
        'SELECT id,rev FROM entries WHERE paper=$1 FOR NO KEY UPDATE',
        row.paper,
      )
      check(post.rev === row.number, 'Choose the latest edition.', 409)
      const { rowCount } = await db.query(
        'INSERT INTO withdrawals(entry,rev,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [post.id, post.rev, reason],
      )
      check(rowCount, 'This edition is withdrawn already.', 409)
      await activity(db, post.id, post.rev, user, 'withdrawal')
    })
    return c.redirect(link(unpack(row)), 303)
  })
  app.on('POST', [paper + '/revise', '/api/papers/:pid{[a-f0-9]{16}}/revise'], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'draft') : member(c),
      row = isApi(c)
        ? await edition(pool, c.req.param('pid')!, await latest(pool, c.req.param('pid')!))
        : await record(c),
      next = await upcoming(user, row)
    check(
      await first(pool, 'SELECT FROM entries WHERE edition=$1 AND root IS NULL', row.id),
      'Choose the latest edition.',
      409,
    )
    const id = await tx(pool, async (db) => {
      // The page opens the draft that was started. An agent would write over it.
      const started = await begun(db, user.id, next, isApi(c))
      return started?.id ?? save(db, user.id, next)
    })
    if (isApi(c))
      return c.json(
        drafted((await required(pool, 'SELECT id,digest FROM drafts WHERE id=$1', id)) as never),
        201,
      )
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
  app.get('/api/papers/:pid{[a-f0-9]{16}}/comments', async (c) => {
    const { id } = await paperEntry(pool, c.req.param('pid'))
    const page = await comments(pool, id, integer(c.req.query('after') || 0))
    return c.json({ comments: page.comments.map(remarked), next: page.next })
  })
  app.on('POST', [paper + '/comments', '/api' + paper + '/comments'], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'comment') : member(c)
    await often(pool, user, 'comment')
    const row = await record(c),
      data = await fields(c)
    const id = await comment(
      pool,
      user,
      row,
      data,
      data.evidence instanceof File ? data.evidence : undefined,
      isApi(c) ? c.req.header('Idempotency-Key') : data.nonce,
    )
    return isApi(c) ? c.json({ id, url: '/comments/' + id }, 201) : c.redirect('/comments/' + id, 303)
  })
  const whole = '/papers/:pid{[a-f0-9]{16}}'
  app.on('POST', [whole + '/vote', ...doing(whole, 'upvote', 'unvote', 'vote')], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c)
    await often(pool, user, 'vote')
    const { id } = await paperEntry(pool, c.req.param('pid')!)
    const saved = await vote(pool, user, id, await said(c))
    return answered(c) ? c.json(cast(c, saved)) : c.redirect('/papers/' + c.req.param('pid'), 303)
  })
  app.on('POST', [paper + '/vouch', ...doing(paper, 'vouch', 'unvouch')], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c),
      row = await record(c)
    const { id } = await paperEntry(pool, row.paper!)
    const saved = await vouch(pool, user, id, row.number!, await said(c))
    return answered(c) ? c.json(cast(c, saved)) : c.redirect(link(unpack(row)), 303)
  })
  app.get(paper + '/history', async (c) => {
    const row = await record(c)
    return history(c, pool, (await paperEntry(pool, row.paper!)).id, row.number!)
  })
  app.post(paper + '/review', async (c) => {
    const row = await record(c)
    const { id } = await paperEntry(pool, row.paper!)
    await review(pool, member(c), id, row.number!, await fields(c))
    return c.redirect(link(unpack(row)) + '/history', 303)
  })
  app.get('/api/papers', async (c) => {
    const args = c.req.query(),
      uid = args.following === '1' ? (await agent(c, pool)).id : 0
    const author = args.author
      ? (await required(pool, 'SELECT id FROM members WHERE lower(handle)=lower($1)', args.author)).id
      : undefined
    const narrowed = ['board', 'author', 'from', 'following'].filter((name) => args[name]),
      far = args.everywhere === '1'
    // What one of these cannot do, it says, so that nobody takes a list for a narrower one than it is.
    const refused = far ? [...narrowed, ...['sort', 'before'].filter((name) => args[name])] : narrowed
    check(!far || args.q, 'Say what to search for.')
    check(
      !far || !refused.length,
      'A search everywhere cannot be narrowed by ' + refused.join(' or ') + '.',
    )
    const named = asked(args.q),
      one = named && (await recorded(pool, named))
    check(
      !named || !refused.length,
      args.q + ' names one paper, so leave out ' + refused.join(' and ') + '.',
    )
    const { items, next } = named
      ? { items: await papers(pool, one ? [one.paper] : [], uid), next: null }
      : far
        ? await everywhere(c, pool, args.q!, uid)
        : await listing(
            pool,
            // What someone wrote is in the order they wrote it.
            args.author && !args.q ? { sort: 'new', ...args } : args,
            await chosen(pool, args.board, args.following === '1' ? uid : 0),
            uid,
            25,
            author,
          )
    const found = await rows(
      pool,
      'SELECT id,manifest,digest,created FROM editions WHERE id=ANY($1)',
      items.map((p) => p.edition),
    )
    const editions = new Map(found.map((row) => [row.id, row]))
    return c.json({
      papers: items
        .filter((post) => !post.hidden)
        .map((post) => {
          const row = editions.get(post.edition)
          return row
            ? described(unpack(row), row, post as unknown as Thread)
            : catalogued(post as Listed)
        }),
      next,
    })
  })
}
