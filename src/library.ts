import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { address } from './auth.ts'
import { boards, grouped, opened } from './boards.ts'
import { citations } from './citations.ts'
import { check, first, integer, required, rows, tx } from './db.ts'
import { activity, comments, entry, here, list, remarked, vote, type Member } from './entries.ts'
import { answered, cast, doing, fields, isApi, said } from './forum.ts'
import { limit, often } from './limits.ts'
import { papers, type Listed } from './listing.ts'
import { at, called, isArxiv, lab, meant, outside } from './names.ts'
import { orcid } from './orcid.ts'
import { comment } from './paper.ts'
import { recorded, taken, type Kept } from './records.ts'
import { lookup } from './sources.ts'
import { agent } from './tokens.ts'
import { names, thread, view, type Ctx, type Env } from './views.ts'
import { look } from './web.ts'

// Where a paper from elsewhere can be read.
export const source = ({
  paper,
  link,
  pdf,
}: {
  paper: string
  link?: string | null
  pdf?: string | null
}) =>
  link
    ? {
        name: 'GitHub',
        url: link,
        pdf: pdf ?? null,
        // GitHub only shows the file on this page of its own.
        open: pdf?.replace(
          /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)/,
          'https://github.com/$1/blob',
        ),
      }
    : isArxiv(paper)
      ? {
          name: 'arXiv',
          url: 'https://arxiv.org/abs/' + paper,
          pdf: 'https://arxiv.org/pdf/' + paper,
        }
      : {
          name: null,
          url: 'https://doi.org/' + encodeURI(paper).replace(/[?#]/g, encodeURIComponent),
          pdf: null,
        }
type Threads = { site: string; id: string; points: number; comments: number; created: string }[]
// How the API writes one.
export const catalogued = (p: Listed, most = 10) => ({
  paper: p.paper,
  version: null,
  title: p.title,
  authors: names((p.authors as string[] | null) ?? [], most),
  summary: p.body,
  boards: (p.boards as { name: string }[]).map((b) => b.name),
  license: p.license,
  published: p.created,
  venue: p.venue,
  doi: p.doi ?? (isArxiv(p.paper!) ? '10.48550/arXiv.' + p.paper : lab(p.paper!) ? null : p.paper),
  source: source({ ...p, paper: p.paper! }).url,
  pdf: source({ ...p, paper: p.paper! }).pdf,
  proof: p.proof,
  votes: p.points,
  comments: p.replies,
  elsewhere: ((p.threads as Threads | null) ?? []).map((t) => ({
    site: t.site,
    url: thread(t),
    points: t.points,
    comments: t.comments,
  })),
})

// What ORCID and arXiv say someone wrote. People can put anything on their own ORCID record, so only what a publisher or a
// registry put there counts. arXiv lists what its accounts wrote, for everyone who linked their ORCID iD there.
async function written(orcid: string) {
  type Source = Record<'source-client-id' | 'assertion-origin-orcid', object | null | undefined>
  type Id = { 'external-id-value'?: string; 'external-id-relationship'?: string }
  type Work = { source?: Source; 'external-ids'?: { 'external-id'?: Id[] } | null }
  const site = process.env.ORCID_URL ?? 'https://pub.orcid.org'
  const [works, own] = await Promise.all([
    fetch(site + `/v3.0/${orcid}/works`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    }).catch(() => null),
    look(`https://arxiv.org/a/${orcid}.json`, 3000).catch((e: Error) => {
      console.error('Claim', e.message)
      return null
    }),
  ])
  check(works?.ok, 'ORCID did not answer. Try again.', 503)
  const { group = [] } = (await works.json()) as { group?: { 'work-summary'?: Work[] }[] }
  const { entries = [] } = (own?.ok ? await own.json() : {}) as { entries?: { id: string }[] }
  const ids = group
    .flatMap((g) => g['work-summary'] ?? [])
    .filter(({ source }) => source?.['source-client-id'] && !source['assertion-origin-orcid'])
    .flatMap((work) => work['external-ids']?.['external-id'] ?? [])
    // A chapter also has the DOI of its book.
    .filter((id) => id['external-id-relationship'] !== 'part-of')
    .map((id) => id['external-id-value'] ?? '')
  return [...ids, ...entries.map((e) => e.id)].map(meant).filter((name) => name !== null)
}
// Every paper here that someone wrote becomes one they answer for. One they were taken off stays that way unless they ask for it.
export async function claim(pool: Pool, user: Member, asked = '') {
  const { name, orcid } = await required(pool, 'SELECT name,orcid FROM members WHERE id=$1', user.id)
  check(orcid, 'Connect your ORCID iD in Settings first.', 403)
  // An archive's word for which journal a paper came out in is its submitter's, so that takes the right name too.
  const mine = await rows<{ paper: string }>(
    pool,
    `SELECT r.paper FROM records r LEFT JOIN entries e USING(paper)
 WHERE r.link IS NULL AND (r.paper=ANY($1) OR r.doi=ANY($1) AND EXISTS(SELECT FROM unnest(r.authors) a WHERE surname(a)=surname($2)))
 AND NOT EXISTS(SELECT FROM removals WHERE entry=e.id) AND (r.paper=$4 OR
 NOT EXISTS(SELECT FROM coauthors c WHERE c.entry=e.id AND c.member=$3 AND c.declined IS NOT NULL)) LIMIT 500`,
    await written(orcid),
    name,
    user.id,
    asked,
  )
  for (const { paper } of mine) {
    const post = await entry(pool, await tx(pool, (db) => taken(db, paper)), user.id)
    if (post.mine) continue
    // Nobody votes for their own work.
    if (post.vote) await vote(pool, user, post.id, 0)
    await tx(pool, async (db) => {
      await db.query(
        `INSERT INTO coauthors(entry,member,joined) VALUES($1,$2,now())
 ON CONFLICT(entry,member) DO UPDATE SET joined=now(),declined=NULL`,
        [post.id, user.id],
      )
      await activity(db, post.id, post.rev, user, 'joined')
    })
  }
  return mine.map((r) => r.paper)
}

// The pages of papers that came out somewhere else.
export function library(app: Hono<Env>, pool: Pool) {
  const paper = `/papers/:name{${outside}}`,
    api = '/api' + paper
  // The one an address names. A paper nobody has opened here before is looked up where it came out.
  async function known(c: Ctx): Promise<Kept> {
    const name = called(c.req.param('name')!)
    check(name, 'Nothing is at this address.', 404)
    const kept = await recorded(pool, name)
    const removal = await first(
      pool,
      'SELECT reason,x.created FROM removals x JOIN entries e ON e.id=x.entry WHERE e.paper=$1',
      kept?.paper ?? name,
    )
    here(removal?.reason, removal?.created)
    if (kept) return kept
    const from = lab(name)
    if (from) check(false, `${from.name} has no paper called ${name}.`, 404)
    await limit(pool, 'lookup ' + address(c), 60, 3600)
    const [who, none] = isArxiv(name)
      ? ['arXiv', 'arXiv has no paper ' + name + '.']
      : ['doi.org', 'Nothing has the DOI ' + name + '.']
    const found = await lookup(pool, name).catch((e: Error) => {
      console.error('Lookup', who, e.message)
      return check(false, who + ' did not answer. Try again in a minute.', 503)
    })
    const made = found && (await recorded(pool, name))
    check(made, none, 404)
    return made
  }
  // An address on arXiv or doi.org is one here too, with the name of the site changed.
  app.get('/:kind{abs|pdf|html}/:name{.+}', (c) => {
    const name = meant('https://arxiv.org' + new URL(c.req.url).pathname)
    check(name, 'Nothing is at this address.', 404)
    return c.redirect(at(name), 301)
  })
  app.get('/:name{10\\.[0-9]+/.+}', (c) => {
    const name = called(c.req.param('name'))
    check(name, 'Nothing is at this address.', 404)
    return c.redirect(at(name), 301)
  })

  app.on('GET', [api + '/comments'], async (c) => {
    const [post] = await papers(pool, [(await known(c)).paper])
    const page = post.id
      ? await comments(pool, post.id, integer(c.req.query('after') || 0))
      : { comments: [], next: null }
    return c.json({ comments: page.comments.map(remarked), next: page.next })
  })
  app.on('GET', [paper + '/citations', api + '/citations'], async (c) => {
    const { paper, doi, title, created } = await known(c)
    return citations(c, pool, { key: paper, paper, doi, created }, { title, at: at(paper) }, isApi(c))
  })
  app.on('GET', [paper, api], async (c) => {
    const record = await known(c),
      user = c.get('member')
    if (record.paper !== c.req.param('name'))
      return c.redirect((isApi(c) ? '/api' : '') + at(record.paper), 301)
    const [p] = await papers(pool, [record.paper], user?.id)
    if (isApi(c)) return c.json({ ...catalogued(p, Infinity), text: p.body })
    const page = p.id
      ? await comments(pool, p.id, integer(c.req.query('after') || 0), user?.id)
      : { comments: [], next: null }
    const authors = p.id
      ? await rows(
          pool,
          `SELECT m.id,m.handle,m.orcid FROM coauthors c JOIN members m ON m.id=c.member
 WHERE entry=$1 AND joined IS NOT NULL ORDER BY joined`,
          p.id,
        )
      : []
    const from = source(record)
    return view(c, 'record', {
      p,
      from,
      reading: from.pdf && c.req.query('read') === '1',
      comments: page.comments,
      more: page.next,
      after: c.req.query('after'),
      authors,
      groups: user && !record.boards.length ? grouped(await boards(pool)) : null,
      chosen: [],
      claimable: !p.mine && !record.link && orcid(),
    })
  })
  app.on('POST', [paper + '/comments', api + '/comments'], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'comment') : member(c)
    await often(pool, user, 'comment')
    const record = await known(c),
      data = await fields(c)
    const id = await comment(
      pool,
      user,
      record.paper,
      data,
      data.evidence instanceof File ? data.evidence : undefined,
      isApi(c) ? c.req.header('Idempotency-Key') : data.nonce,
    )
    if (isApi(c)) return c.json({ id, url: '/comments/' + id }, 201)
    // Someone reading the PDF here goes back to it.
    return c.redirect(data.read ? `${at(record.paper)}?read=1#c${id}` : '/comments/' + id, 303)
  })
  app.on('POST', [paper + '/vote', ...doing(paper, 'upvote', 'unvote', 'vote')], async (c) => {
    const user = isApi(c) ? await agent(c, pool, 'vote') : member(c)
    await often(pool, user, 'vote')
    const record = await known(c),
      value = await said(c)
    const id = await tx(pool, (db) => taken(db, record.paper))
    const saved = await vote(pool, user, id, value)
    return answered(c) ? c.json(cast(c, saved)) : c.redirect(at(record.paper), 303)
  })
  // A DOI does not say what field its paper is in, so the first person to know puts it on its boards.
  app.post(paper + '/boards', async (c) => {
    const user = member(c)
    await often(pool, user, 'suggestion')
    const record = await known(c),
      names = await opened(pool, (await c.req.formData()).getAll('boards'))
    check(names.length, 'Choose at least one board.')
    await tx(pool, async (db) => {
      const id = await taken(db, record.paper)
      await db.query('SELECT FROM entries WHERE id=$1 FOR NO KEY UPDATE', [id])
      check(
        user.moderator || !(await first(db, 'SELECT FROM listings WHERE entry=$1', id)),
        'It is on a board already.',
        409,
      )
      await list(db, id, names)
      await db.query(
        `UPDATE records SET boards=(SELECT array_agg(board ORDER BY position) FROM listings WHERE entry=$1) WHERE paper=$2`,
        [id, record.paper],
      )
    })
    return c.redirect(at(record.paper), 303)
  })
  app.post(paper + '/claim', async (c) => {
    const user = member(c),
      record = await known(c),
      { remove } = await fields(c)
    // Someone takes themselves off a paper that is not theirs, or a moderator does.
    if (remove) {
      const them = await required(pool, 'SELECT id FROM members WHERE handle=$1', remove)
      check(user.moderator || them.id === user.id, 'Moderator required.', 403)
      await pool.query(
        `UPDATE coauthors SET joined=NULL,declined=now() WHERE member=$1
 AND entry=(SELECT id FROM entries WHERE paper=$2)`,
        [them.id, record.paper],
      )
      return c.redirect(at(record.paper), 303)
    }
    await often(pool, user, 'suggestion')
    check(
      (await claim(pool, user, record.paper)).includes(record.paper),
      isArxiv(record.paper)
        ? 'arXiv does not list this paper under your ORCID iD. Link the iD to your arXiv account, then try again.'
        : 'Its publisher has not put this paper on your ORCID record.',
    )
    return c.redirect(at(record.paper), 303)
  })
}
