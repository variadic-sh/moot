import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { member, agent } from './accounts.ts'
import {
  ballot,
  comments,
  edit,
  entry,
  feed,
  follow,
  message,
  nominate,
  react,
  review,
  tags,
  type Fields,
} from './board.ts'
import { view, url, type Env, type Ctx } from './views.ts'
import { integer, first, required, rows, check } from './db.ts'
import { draft } from './paper.ts'

export async function fields(c: Ctx): Promise<Fields> {
  if (c.req.header('content-type')?.startsWith('application/json')) {
    const obj = await c.req.json().catch(() => null)
    check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Expected JSON.')
    return obj as Fields
  }
  const form = await c.req.formData()
  return { ...Object.fromEntries(form), ...(form.has('tags') ? { tags: form.getAll('tags') } : {}) }
}
export const isApi = (c: Ctx) => c.req.path.startsWith('/api/')
const responseJson = (c: Ctx) => isApi(c) || c.req.header('accept') === 'application/json'
const location = (id: number, root?: number | null) =>
  root ? '/posts/' + root + '?at=' + id + '#c' + id : '/posts/' + id
const num = (c: Ctx) => integer(c.req.param('id'))
export function forum(app: Hono<Env>, pool: Pool) {
  const viewer = (c: Ctx) => c.get('member')?.id ?? 0
  app.get('/welcome', (c) => c.redirect('/', 301))
  // A token is for the site that made it, so a copy of OpenKen has to name itself.
  const { origin } = new URL(process.env.BETTER_AUTH_URL!)
  for (const [path, name] of [['/tools', 'clients'], ['/api', 'api'], ['/about', 'about']])
    app.get(path, (c) => view(c, name, { elsewhere: origin === 'https://openken.org' ? '' : origin }))
  app.get('/tags', async (c) => {
    const all = await tags(pool, viewer(c))
    return view(c, 'tags', { tags: all, pending: all.filter((t) => !t.approved) })
  })
  app.get('/api/tags', async (c) => c.json({ tags: await tags(pool) }))
  app.post('/tags', async (c) => {
    const id = await nominate(pool, member(c).id, await fields(c))
    return c.redirect('/tags#tag-' + id, 303)
  })
  app.post('/tags/:id/vote', async (c) => {
    const { value } = await fields(c)
    check(typeof value === 'string' && ['1', '0', '-1'].includes(value), 'Invalid ballot.')
    await ballot(pool, num(c), member(c).id, Number(value))
    return c.redirect('/tags#tag-' + num(c), 303)
  })
  app.on('GET', ['/', '/board', '/archive', '/people/:handle', '/api/board'], async (c) => {
    const uid = viewer(c),
      args = c.req.query()
    const papers_only = c.req.path === '/archive' || args.type === 'paper'
    if (isApi(c))
      return c.json(
        await feed(pool, args, args.following === '1' ? (await agent(c, pool)).id : 0, papers_only),
      )
    if (args.following === '1') member(c)
    const person = c.req.param('handle')
      ? await required(
          pool,
          'SELECT id,handle,score FROM members WHERE lower(handle)=lower($1)',
          c.req.param('handle'),
        )
      : null
    const { items, next } = await feed(pool, args, uid, papers_only, person?.id)
    const recent = await rows(
      pool,
      'SELECT * FROM board WHERE root IS NOT NULL ORDER BY id DESC LIMIT 4',
    )
    const ledger =
      person && uid === person.id
        ? await rows(
            pool,
            `SELECT k.delta,a.entry,a.rev,r.title,r.body FROM karma_log k
    JOIN activity a ON k.event=a.id JOIN revisions r ON r.entry=a.entry AND r.rev=a.rev
    WHERE k.account=$1 ORDER BY k.event DESC LIMIT 15`,
            uid,
          )
        : []
    return view(c, 'index', {
      front: c.req.path === '/' && !uid && !['q', 'tag', 'following', 'before'].some((k) => args[k]),
      items,
      person,
      papers_only,
      ledger,
      recent,
      tags: (await tags(pool, uid)).filter((t) => t.approved),
      more_url: next ? url(c.req.path, { ...args, ...next }) : null,
    })
  })
  app.get('/api/board/events', async (c) => {
    const after = integer(c.req.query('after') || 0)
    const events = await rows(
      pool,
      `SELECT a.*,m.handle,b.tags FROM activity a JOIN members m ON m.id=a.actor
   JOIN board b ON b.id=a.entry WHERE a.id>$1 AND ($2='' OR $2=ANY(b.tags)) ORDER BY a.id LIMIT 100`,
      after,
      c.req.query('tag') || c.req.query('topic') || '',
    )
    return c.json({ events, after: events.at(-1)?.id ?? after })
  })
  app.get('/api/board/:id', async (c) => {
    const post = await entry(pool, num(c))
    return c.json({
      entry: post,
      ...(await comments(pool, post.root || num(c), integer(c.req.query('after') || 0))),
    })
  })
  app.get('/posts/:id', async (c) => {
    const uid = viewer(c),
      post = await entry(pool, num(c), uid)
    if (post.root) return c.redirect(location(num(c), post.root))
    const at = c.req.query('at')
    // A link to one reply opens with the replies leading up to it.
    const earlier = 'SELECT id FROM entries WHERE root=$1 AND id<$2 ORDER BY id DESC OFFSET 24 LIMIT 1'
    const after = at
      ? ((await first(pool, earlier, num(c), integer(at)))?.id ?? 0)
      : integer(c.req.query('after') || 0)
    const page = await comments(pool, num(c), after, uid)
    const followed = (await tags(pool, uid)).filter((t) => t.following).map((t) => t.name)
    const related = await rows(
      pool,
      `SELECT id,title FROM board WHERE root IS NULL AND current
    AND id<>$1 AND tags && $2::text[] ORDER BY id DESC LIMIT 4`,
      num(c),
      post.tags,
    )
    return view(c, 'thread', {
      post,
      comments: page.comments,
      more: page.next,
      after,
      related,
      followed,
      admin: c.get('member')?.moderator,
    })
  })
  app.on('GET', ['/posts/:id/history', '/api/board/:id/revisions/:rev'], async (c) => {
    const id = num(c),
      post = await entry(pool, id)
    const rev = integer(c.req.param('rev') || c.req.query('rev') || post.rev)
    const version = await required(
      pool,
      `SELECT r.*,coalesce(d.result,0) result,d.reason FROM revisions r
     LEFT JOIN decisions d USING(entry,rev) WHERE entry=$1 AND rev=$2`,
      id,
      rev,
    )
    if (isApi(c)) return c.json(version)
    const actions = await rows(
      pool,
      `SELECT a.*,m.handle FROM activity a JOIN members m ON m.id=a.actor
    WHERE entry=$1 AND rev=$2 AND kind IN ('paper','post','comment','edit','vouch','review') ORDER BY id DESC LIMIT 100`,
      id,
      rev,
    )
    const supporters = await rows(
      pool,
      `SELECT m.handle FROM reactions a JOIN members m ON m.id=a.actor
    WHERE entry=$1 AND rev=$2 AND vouch=1 ORDER BY handle`,
      id,
      rev,
    )
    const prior =
      rev !== post.rev && c.get('member')?.moderator && viewer(c) !== post.author
        ? {
            ...version,
            id,
            ...(await first(
              pool,
              'SELECT vote,vouch AS vouched FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3',
              id,
              rev,
              viewer(c),
            )),
          }
        : null
    return view(c, 'history', { post, version, actions, supporters, prior })
  })
  app.on('GET', ['/compose', '/posts/:id/edit'], async (c) => {
    const user = member(c),
      post = c.req.param('id') ? await entry(pool, num(c)) : null
    if (post)
      check(post.author === user.id && !post.note && !post.edition && !post.result, 'Not editable.', 403)
    return view(c, 'compose', { post, tags: (await tags(pool)).filter((t) => t.approved) })
  })
  app.on('POST', ['/compose', '/posts/:id/reply', '/api/board', '/api/board/:id/reply'], async (c) => {
    const user = isApi(c) ? await agent(c, pool) : member(c),
      data = await fields(c)
    const id = await message(
      pool,
      user,
      data,
      c.req.param('id') ? num(c) : undefined,
      isApi(c) ? c.req.header('Idempotency-Key') : data.nonce,
    )
    const url = location(id, (await entry(pool, id)).root)
    return isApi(c) ? c.json({ id, url }, 201) : c.redirect(url, 303)
  })
  app.post('/posts/:id/edit', async (c) => {
    await edit(pool, member(c), num(c), await fields(c))
    return c.redirect('/posts/' + num(c), 303)
  })
  app.on('POST', ['/posts/:id/react', '/api/board/:id/react'], async (c) => {
    const user = isApi(c) ? await agent(c, pool) : member(c),
      data = await fields(c)
    if (!isApi(c)) {
      check(typeof data.value === 'string' && ['1', '0', '-1'].includes(data.value), 'Invalid reaction.')
      data.value = Number(data.value)
    }
    const saved = await react(pool, user, num(c), data)
    return responseJson(c) ? c.json(saved) : c.redirect('/posts/' + num(c), 303)
  })
  app.on('POST', ['/posts/:id/review', '/posts/:id/revisions/:rev/review'], async (c) => {
    const prior = c.req.param('rev')
    await review(pool, member(c), num(c), await fields(c), prior ? integer(prior) : undefined)
    return c.redirect('/posts/' + num(c) + (prior ? '/history?rev=' + prior : ''), 303)
  })
  app.post('/posts/:id/draft', async (c) => {
    const user = member(c),
      post = await entry(pool, num(c)),
      data = new FormData()
    check(post.author === user.id && !post.edition, 'Not your post.', 403)
    check(post.rev === integer((await fields(c)).rev), 'Stale revision.', 409)
    data.set('source', post.body)
    data.set('title', post.title || post.thread_title || '')
    data.set('byline', user.handle)
    data.set('license', 'All rights reserved')
    for (const tag of post.tags ?? []) if (tag) data.append('tags', tag)
    const id = await draft(pool, user, data, undefined, { discussion: '/posts/' + post.id })
    return c.redirect('/drafts/' + id, 303)
  })
  app.on('POST', ['/follow', '/api/board/follow'], async (c) => {
    const user = isApi(c) ? await agent(c, pool) : member(c),
      data = await fields(c)
    const name = data.tag ?? data.topic
    const result = await follow(pool, user.id, name, isApi(c) ? data.following : data.state === '1')
    return responseJson(c) ? c.json(result) : c.redirect(url('/board', { tag: name }), 303)
  })
}
