import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { local, operations } from '../client/operations.mjs'
import { member } from './accounts.ts'
import { agent, permissions } from './tokens.ts'
import {
  ballot,
  boards,
  chosen,
  decline,
  disciplines,
  follow,
  grouped,
  slug,
  suggest,
  type Board,
} from './boards.ts'
import { edit, entry, feed, place, review, vote, type Fields } from './entries.ts'
import { hand, show } from './files.ts'
import { often } from './limits.ts'
import { asked, everywhere, listing, fromLabs } from './listing.ts'
import { at } from './names.ts'
import type { FileInfo } from './paper.ts'
import { followed as companions, followPerson, profile, ranking } from './people.ts'
import { level, levels, most, progress } from './reputation.ts'
import { legal, view, url, type Env, type Ctx } from './views.ts'
import { integer, first, required, rows, check } from './db.ts'

export async function fields(c: Ctx): Promise<Fields> {
  if (c.req.header('content-type')?.startsWith('application/json')) {
    const obj = await c.req.json().catch(() => null)
    check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Expected JSON.')
    return obj as Fields
  }
  return Object.fromEntries(await c.req.formData())
}
export const isApi = (c: Ctx) => c.req.path.startsWith('/api/')
// A page's script asks for JSON where its form would load a page.
export const answered = (c: Ctx) =>
  isApi(c) || c.req.path === '/mcp' || c.req.header('accept') === 'application/json'
const choice = (value: unknown) => (['1', '0', '-1'].includes(String(value)) ? Number(value) : undefined)
// What someone does to something is the last word of its address in the API. The buttons on a page send a number instead. So do
// copies of the command from before 0.4, to /vote, /vouch, and /follow.
const verbs: Record<string, number> = { upvote: 1, downvote: -1, vouch: 1, follow: 1 }
export async function said(c: Ctx): Promise<unknown> {
  const verb = c.req.path.split('/').at(-1)!
  if (!isApi(c)) {
    const { value, state } = await fields(c)
    return choice(value ?? state)
  }
  if (!['vote', 'vouch', 'follow'].includes(verb)) return verbs[verb] ?? 0
  const { value, following } = { ...(await c.req.json<Fields>().catch(() => null)) }
  return value ?? (typeof following === 'boolean' ? Number(following) : verbs[verb])
}
// Where the API takes a verb for something.
export const doing = (thing: string, ...can: string[]) => can.map((verb) => `/api${thing}/${verb}`)
// Someone's vote on something, once it is saved. The scripts on a page read a number, and so do those copies of the command.
export const cast = (c: Ctx, saved: Awaited<ReturnType<typeof vote>>) =>
  !isApi(c) || c.req.path.endsWith('/vote')
    ? saved
    : { ...saved, vote: ['down', null, 'up'][saved.vote + 1], vouched: Boolean(saved.vouched) }
const num = (c: Ctx) => integer(c.req.param('id'))

// What happened to one revision of an entry, and who stood behind it.
export async function history(c: Ctx, pool: Pool, id: number, rev: number) {
  const user = c.get('member'),
    post = await entry(pool, id, user?.id)
  const version = await required(
    pool,
    `SELECT r.*,coalesce(d.result,0) result,d.reason FROM revisions r
     LEFT JOIN decisions d USING(entry,rev) WHERE entry=$1 AND rev=$2`,
    id,
    rev,
  )
  const actions = await rows(
    pool,
    `SELECT a.*,m.handle FROM activity a JOIN members m ON m.id=a.actor
    WHERE entry=$1 AND rev=$2 AND kind IN ('paper','comment','edit','vouch','review','withdrawal','joined') ORDER BY id DESC LIMIT 100`,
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
  const took = await first(
    pool,
    'SELECT FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3 AND (vote<>0 OR vouch<>0)',
    ...[id, rev, user?.id ?? 0],
  )
  return view(c, 'history', {
    post,
    version,
    actions,
    supporters,
    reviewing: user?.moderator && !post.mine && !took,
  })
}
// The commands as the page about them lists them: what to type, what it does, and the permission it needs. The command's own
// help says the same.
const typed = Object.entries(operations({ origin: 'https://moot.phd', request: async () => ({}) })).map(
  ([name, { usage, title, permission, mine }]) => ({
    row: [(name + ' ' + usage).trim(), title],
    needs: permission ?? (mine && 'any'),
  }),
)
const commands = {
  reading: typed.filter((t) => !t.needs).map((t) => t.row),
  writing: typed
    .filter((t) => t.needs)
    .map(({ row, needs }) => [...row, needs[0].toUpperCase() + needs.slice(1)]),
  local: Object.entries(local).map(([name, { usage, title }]) => [(name + ' ' + usage).trim(), title]),
}
export function forum(app: Hono<Env>, pool: Pool) {
  const viewer = (c: Ctx) => c.get('member')?.id ?? 0
  // A token is for the site that made it, so a copy of Moot has to name itself.
  const { origin } = new URL(process.env.BETTER_AUTH_URL!)
  for (const [path, name] of [
    ['/cli', 'cli'],
    ['/about', 'about'],
  ])
    app.get(path, (c) =>
      view(c, name, {
        commands,
        permissions,
        levels,
        most,
        elsewhere: origin === 'https://moot.phd' ? '' : origin,
      }),
    )

  // These were two pages. A link to one part of the first still lands on it.
  app.get('/tools', (c) => c.redirect('/cli', 301))
  app.get('/api', (c) => c.redirect('/cli#api', 301))

  for (const name of ['terms', 'privacy'])
    app.get('/' + name, (c) => {
      check(legal(), 'Nothing is at this address.', 404)
      return view(c, name, { github: !!process.env.GITHUB_CLIENT_ID })
    })
  app.get('/boards', async (c) => {
    const all = await boards(pool, viewer(c))
    return view(c, 'boards', {
      groups: grouped(all),
      suggested: all.filter((b) => !b.opened),
      disciplines,
    })
  })
  app.get('/api/boards', async (c) =>
    c.json({
      boards: (await boards(pool))
        .filter((b) => b.opened)
        .map(({ slug, name, field, papers, records }) => ({
          slug,
          name,
          field,
          papers: papers + records,
        })),
    }),
  )
  app.post('/boards', async (c) => {
    const user = member(c)
    await often(pool, user, 'suggestion')
    const id = await suggest(pool, user.id, await fields(c))
    return c.redirect('/boards#suggested-' + id, 303)
  })
  app.post('/boards/suggested/:id/vote', async (c) => {
    const { opened } = await ballot(pool, num(c), member(c), choice((await fields(c)).value) as number)
    return c.redirect('/boards' + (opened ? '' : '#suggested-' + num(c)), 303)
  })
  app.post('/boards/suggested/:id/decline', async (c) => {
    await decline(pool, member(c), num(c))
    return c.redirect('/boards#suggest', 303)
  })
  const field = '/boards/:slug'
  app.on('POST', [field + '/follow', ...doing(field, 'follow', 'unfollow')], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c),
      name = slug(c.req.param('slug')!)
    const result = await follow(pool, user.id, name, (await said(c)) === 1)
    return answered(c) ? c.json(result) : c.redirect('/boards/' + name, 303)
  })
  const someone = '/people/:handle'
  app.on('POST', [someone + '/follow', ...doing(someone, 'follow', 'unfollow')], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c),
      handle = c.req.param('handle')!
    await often(pool, user, 'vote')
    const result = await followPerson(pool, user.id, handle, (await said(c)) === 1)
    return answered(c) ? c.json(result) : c.redirect('/people/' + handle, 303)
  })
  // Everyone by what their work earned, for a month or for good, on one board or on all of them.
  app.on('GET', ['/people', '/api/people'], async (c) => {
    const args = c.req.query(),
      all = await boards(pool),
      board = all.find((b) => b.opened && b.slug === slug(args.board ?? ''))
    check(
      board || !args.board,
      'There is no board called ' + args.board + '. See /boards for the list.',
      404,
    )
    const { people, next } = await ranking(pool, {
      period: args.period || 'month',
      board: board?.id,
      before: args.before,
      uid: viewer(c),
    })
    if (isApi(c))
      return c.json({
        people: people.map(({ place, handle, name, orcid, reputation, earned, followers }) => ({
          place,
          handle,
          name,
          orcid,
          reputation,
          earned,
          followers,
        })),
        next,
      })
    return view(c, 'people', {
      people,
      board,
      groups: grouped(all),
      more_url: next ? url('/people', { ...args, before: next }) : null,
    })
  })

  app.on('GET', ['/', '/papers', '/boards/:slug', '/people/:handle'], async (c) => {
    const uid = viewer(c),
      args = c.req.query(),
      slug = c.req.param('slug'),
      all = await boards(pool, uid)
    if (args.following === '1') member(c)
    const board = slug && all.find((b) => b.slug === slug && b.opened)
    check(board || !slug, 'There is no board at this address.', 404)
    const handle = c.req.param('handle'),
      person = handle ? await profile(pool, handle, uid) : null
    // A search for a paper's own ID, or a link to it, goes to the paper.
    const named = asked(args.q)
    if (named) return c.redirect(at(named), 302)
    const wide = args.everywhere === '1' && !slug && args.q
    const { items, next } = person
      ? await feed(pool, person.id, integer(args.before || 0), uid)
      : wide
        ? await everywhere(c, pool, wide, uid)
        : await listing(pool, args, await chosen(pool, slug, args.following === '1' ? uid : 0), uid)
    const recent = await rows(
      pool,
      'SELECT * FROM feed WHERE root IS NOT NULL AND hidden IS NULL ORDER BY id DESC LIMIT 4',
    )
    const ledger =
      person && uid === person.id
        ? await rows(
            pool,
            `SELECT k.delta,a.kind,a.rev,f.id,f.root,f.paper,CASE WHEN f.hidden IS NULL THEN coalesce(f.thread_title,f.title) ELSE 'Removed' END AS title FROM reputation_log k
    JOIN activity a ON k.event=a.id JOIN feed f ON f.id=a.entry WHERE k.account=$1 ORDER BY k.event DESC LIMIT 15`,
            uid,
          )
        : []
    // Where someone stands this month, if they are among the first hundred.
    const rank =
      person &&
      (await ranking(pool, { period: 'month' }, 100)).people.find((p) => p.id === person.id)?.place
    // Whoever did best this month, or since the start while the month has nobody.
    const best = async (period: string) =>
      person ? [] : (await ranking(pool, { period, board: board ? board.id : 0 }, 5)).people
    const month = await best('month'),
      leaders = month.length ? month : await best('all')
    // Beside the feed: the boards someone follows, or else the ones with the most papers.
    const followed = all.filter((b) => b.following)
    const people = uid && !board && !person ? await companions(pool, uid) : []
    const size = (b: Board) => b.papers + b.records
    const busiest = all.filter(size).sort((a, b) => size(b) - size(a))
    return view(c, 'index', {
      front: c.req.path === '/' && !uid && !args.q && !args.before,
      items,
      person,
      board,
      progress: person && progress(person),
      rank,
      leaders,
      monthly: !!month.length,
      companions: people.slice(0, 8),
      ledger,
      recent,
      origins: person || board ? [] : await fromLabs(pool),
      groups: grouped(all),
      beside: followed.length ? followed : busiest.slice(0, 8),
      following: !!followed.length,
      follows:
        !!uid && !board && !person && (args.following === '1' || !!followed.length || !!people.length),
      wide: !!wide,
      more_url: next ? url(c.req.path, { ...args, before: next }) : null,
    })
  })
  app.get('/api/people/:handle', async (c) => {
    const p = await profile(pool, c.req.param('handle'))
    const { handle, name, orcid, reputation, papers, comments, followers } = p
    return c.json({
      handle,
      name,
      orcid,
      reputation,
      level: level({ orcid, moderator: p.moderator, reputation }).name,
      papers,
      comments,
      followers,
    })
  })
  for (const path of ['/board', '/archive'])
    app.get(path, (c) => c.redirect(url('/papers', c.req.query()), 301))

  app.get('/api/events', async (c) => {
    const after = integer(c.req.query('after') || 0),
      board = c.req.query('board')
    // A board that is not there has no news, which would look like a quiet one.
    await chosen(pool, board)
    const events = await rows(
      pool,
      `SELECT a.id,a.kind,a.created,m.handle,a.agent,a.data,coalesce(e.paper,p.paper) AS paper,
  CASE WHEN e.root IS NULL AND e.author IS NOT NULL THEN a.rev ELSE v.number END AS version,CASE WHEN e.root IS NOT NULL THEN e.id END AS comment
  FROM activity a JOIN members m ON m.id=a.actor JOIN entries e ON e.id=a.entry LEFT JOIN editions v ON v.id=e.edition
  LEFT JOIN entries p ON p.id=e.root WHERE a.id>$1 AND a.kind NOT IN ('vote','invitation') AND ($2='' OR EXISTS(SELECT FROM listings l JOIN boards b ON b.id=l.board
   WHERE l.entry=coalesce(e.root,e.id) AND b.slug=$2)) ORDER BY a.id LIMIT 100`,
      after,
      slug(board ?? ''),
    )
    return c.json({ events, after: events.at(-1)?.id ?? after })
  })

  app.get('/comments', async (c) => {
    const list = await rows(
      pool,
      `SELECT * FROM feed WHERE root IS NOT NULL AND hidden IS NULL AND ($1='' OR kind=$1) AND id<$2 ORDER BY id DESC LIMIT 51`,
      c.req.query('kind') || '',
      integer(c.req.query('before') || 2147483647),
    )
    return view(c, 'comments', {
      comments: list.slice(0, 50),
      more: list.length > 50 ? list[49].id : null,
    })
  })
  const comment = '/comments/:id{[0-9]+}'
  const written = async (c: Ctx) => {
    const post = await entry(pool, num(c), viewer(c))
    check(post.root, 'Nothing is at this address.', 404)
    return post
  }
  app.get(comment, async (c) => {
    await written(c)
    return c.redirect(await place(pool, num(c)), 303)
  })
  app.on('GET', [comment + '/evidence', comment + '/evidence/image'], async (c) => {
    const evidence = (await written(c)).evidence as FileInfo
    return c.req.path.endsWith('/image') ? show(c, pool, evidence) : hand(c, pool, evidence)
  })
  app.get(comment + '/history', async (c) => {
    const { rev } = await written(c)
    return history(c, pool, num(c), integer(c.req.query('rev') || rev))
  })
  app.get(comment + '/edit', async (c) => {
    const post = await written(c)
    check(post.author === member(c).id && !post.result, 'You can edit your own comments.', 403)
    return view(c, 'comment', { post })
  })
  app.on('POST', [comment + '/edit', '/api' + comment + '/edit'], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'comment') : member(c),
      data = await fields(c)
    const revision = await edit(
        pool,
        user,
        num(c),
        isApi(c) ? { body: data.body, rev: data.revision } : { ...data, rev: data.rev ?? '' },
      ),
      url = '/comments/' + num(c)
    return isApi(c) ? c.json({ id: num(c), revision, url }) : c.redirect(url, 303)
  })
  const votes = [comment + '/vote', ...doing(comment, 'upvote', 'downvote', 'unvote', 'vote')]
  app.on('POST', votes, async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c)
    await written(c)
    await often(pool, user, 'vote')
    const saved = await vote(pool, user, num(c), await said(c))
    return answered(c) ? c.json(cast(c, saved)) : c.redirect('/comments/' + num(c), 303)
  })
  app.post(comment + '/review', async (c) => {
    await written(c)
    const data = await fields(c)
    await review(pool, member(c), num(c), integer(data.rev), data)
    return c.redirect('/comments/' + num(c) + '/history?rev=' + data.rev, 303)
  })
}
