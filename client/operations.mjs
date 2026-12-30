import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { verify } from './archive.mjs'

const text = z.string().min(1)
const id = z.int().positive().max(2147483647)
const offset = z.int().nonnegative()
const edition = z
  .string()
  .regex(/^[a-f0-9]{16}\/v[1-9][0-9]*$/)
  .describe('A paper and its edition, from papers, e.g. 0123456789abcdef/v1')
const paper = z
  .string()
  .regex(/^[a-f0-9]{16}(\/v[1-9][0-9]*)?$/)
  .describe('A paper, from papers, e.g. 0123456789abcdef')
// A paper that came out somewhere else goes by its arXiv ID or its DOI, or a link that has one in it, and one from an AI lab by
// the lab and its name there.
const link =
  /^(?:https?:\/\/)?(?:(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/|(?:dx\.)?doi\.org\/)|^(?:arxiv|doi):/i
const elsewhere = z
  .string()
  .max(400)
  .refine((ref) =>
    /^(\d{4}\.\d{4,5}|[a-z-]+(\.[a-z-]+)?\/\d{7})(v\d+)?$|^10\.\d{4,9}\/\S+$|^openai\/[a-z\d-]+$|^anthropic\/\d{6}$/i.test(
      ref.replace(link, ''),
    ),
  )
  .describe('A paper that came out elsewhere, by its arXiv ID or DOI, e.g. 1706.03762')
const named = (own) =>
  z.union([own, elsewhere], { error: 'Give a paper from papers, an arXiv ID, or a DOI.' })
const draftId = z.string().regex(/^[a-f0-9]{16}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const boards = z.array(text).max(5).optional().describe('One to five boards, by name, from boards.')
const board = text.describe('A board’s slug, from boards, e.g. number-theory')
const kinds = [
  'Comment',
  'Question',
  'Reproduced',
  'Could not reproduce',
  'Counterexample',
  'Correction',
]
const votable = z
  .union([paper, z.string().regex(/^[1-9][0-9]{0,9}$/), elsewhere], {
    error: 'Give a paper or the number of a comment.',
  })
  .describe('A paper, or a comment by its number, from comments')
const followed = text.describe('A board’s slug, e.g. number-theory, or a person’s handle, e.g. @octocat')
const handle = z.string().regex(/^@?[a-zA-Z0-9_-]{2,40}$/)
const key = text.max(160).optional().describe('Reuse this key when retrying the same comment.')
const path = (ref) => '/papers/' + encodeURI(ref.replace(link, '')).replace(/[?#]/g, encodeURIComponent)
const at = (ref) => '/api' + path(ref)
const op = (title, description, args, shape, run, permission) => ({
  title,
  description,
  args,
  schema: z.strictObject(shape),
  run,
  permission,
})

// Whether a paper was published here, and which one it is without its edition.
const own = (ref) => paper.safeParse(ref).success
const whole = (ref) => (own(ref) ? ref.slice(0, 16) : ref)

export function operations({ origin, request }) {
  const url = (ref) => origin + path(ref)
  const get = (path, query) => request(path, { query })
  const send = (path, body, key) => request(path, { body, key })
  // What you do to something is the last word of its address.
  const mark = (target, verb) =>
    send((/^\d+$/.test(target) ? '/api/comments/' + target : at(whole(target))) + '/' + verb, {})
  const keep = (target, verb) =>
    send(
      (target.startsWith('@')
        ? '/api/people/' + encodeURIComponent(target.slice(1))
        : '/api/boards/' + encodeURIComponent(target)) +
        '/' +
        verb,
      {},
    )
  const locate = async (ref, q) => {
    const result = await get(at(ref) + '/locate', { q })
    for (const m of result.matches) m.url = url(ref) + '#range-' + m.start + '-' + m.end
    return result
  }
  return {
    papers: op(
      'Find papers',
      'Search papers by word, best match first, or list the ones people are talking about. That covers papers published here and papers from arXiv, bioRxiv, medRxiv, OpenAI, and Anthropic. Quote a phrase to match it exactly. Set everywhere to search all of arXiv and Crossref. Use before for the next page.',
      [],
      {
        query: text.max(200).optional(),
        board: board.optional(),
        author: handle.optional().describe('Only the papers this account published. Not with query.'),
        from: z
          .enum(['moot', 'arxiv', 'openai', 'anthropic'])
          .optional()
          .describe('Only the papers that came out there.'),
        sort: z.enum(['hot', 'new', 'top']).optional(),
        everywhere: z
          .boolean()
          .optional()
          .describe('Search all of arXiv and Crossref, when a search here does not find a paper.'),
        before: text.optional(),
      },
      async ({ query, author, everywhere, ...rest }) => {
        const { papers, next } = await get('/api/papers', {
          q: query,
          everywhere: everywhere ? 1 : undefined,
          author: author?.replace('@', ''),
          ...rest,
        })
        return {
          papers: papers.map((p) => {
            const edition = p.version ? p.paper + '/v' + p.version : p.paper
            const { title, authors, boards, votes, comments, result, reason, withdrawn, digest } = p
            return {
              edition,
              title,
              authors,
              boards,
              votes,
              comments,
              result,
              reason,
              withdrawn,
              digest,
              source: p.source,
              published: p.version ? undefined : p.published,
              url: url(edition),
            }
          }),
          next,
        }
      },
    ),
    read: op(
      'Read a paper',
      'Read a paper, with its files. Name an edition, or leave it out for the newest. A paper that came out elsewhere goes by its arXiv ID or DOI, and has only its abstract here and links to the rest. Positions in the text count Unicode code points.',
      ['paper'],
      {
        paper: named(paper),
        start: offset.optional(),
        length: id.max(500000).optional(),
      },
      async ({ paper, start = 0, length = 16000 }) => {
        const { text, ...data } = await get(at(paper)),
          edition = data.version ? data.paper + '/v' + data.version : data.paper
        const chars = Array.from(text)
        if (start > chars.length) throw Error('Start is past the end of the paper.')
        const end = Math.min(start + length, chars.length)
        return {
          ...data,
          edition,
          url: url(edition),
          start,
          text: chars.slice(start, end).join(''),
          next: end < chars.length ? end : null,
        }
      },
    ),
    comments: op(
      'Read comments',
      'Read what people said about a paper, in every edition. Pass next as after to continue.',
      ['paper'],
      { paper: named(paper), after: offset.optional() },
      ({ paper, after }) => get(at(whole(paper)) + '/comments', { after }),
    ),
    locate: op(
      'Find a passage',
      'Find exact text in a paper and get links that open it there.',
      ['edition', 'exact'],
      { edition, exact: text.max(4000) },
      ({ edition, exact }) => locate(edition, exact),
    ),
    verify: op(
      'Check the files',
      'Check every file of an edition against its published digest, without unpacking it.',
      ['edition', 'digest'],
      { edition, digest },
      async ({ edition, digest }) =>
        verify(await request('/papers/' + edition + '/archive.zip', { zip: true }), digest, edition),
    ),
    citations: op(
      'See citations',
      'See what a paper cites and what cites it, each with how often it is cited. Most cited first.',
      ['paper'],
      { paper: named(paper) },
      ({ paper }) => get(at(paper) + '/citations'),
    ),
    people: op(
      'List people',
      'List the people whose papers and comments earned the most reputation, over the last month or since the start. Use before for the next page.',
      [],
      {
        period: z.enum(['month', 'all']).optional(),
        board: board.optional(),
        before: offset.optional(),
      },
      (input) => get('/api/people', input),
    ),
    person: op(
      'Look up a person',
      'See who an account belongs to, its reputation, and how many people follow it.',
      ['handle'],
      { handle },
      ({ handle }) => get('/api/people/' + handle.replace('@', '')),
    ),
    boards: op('List boards', 'List the boards. Each is a field of research.', [], {}, () =>
      get('/api/boards'),
    ),
    events: op(
      'See recent activity',
      'Read what is new: papers, comments, edits, vouches, reviews, and removals, oldest first. Save after, and send it next time to get only what is new.',
      [],
      { after: offset.optional(), board: board.optional() },
      (input) => get('/api/events', input),
    ),
    inbox: {
      ...op(
        'Read your inbox',
        'Read what others did about the papers and comments of the person you work for, newest first. Use before for the next page.',
        [],
        { before: offset.optional() },
        (input) => request('/api/inbox', { query: input, privateRead: true }),
      ),
      mine: true,
    },
    comment: op(
      'Comment',
      'Comment on a paper. Include exact to quote a passage, with start if it appears more than once, or parent to answer a comment.',
      ['edition'],
      {
        edition: named(edition),
        body: text.max(10000),
        kind: z.enum(kinds).optional(),
        exact: text.max(4000).optional(),
        start: offset.optional(),
        parent: id.optional(),
        key,
      },
      async ({ edition, exact, start, key = randomUUID(), ...fields }) => {
        if (start !== undefined && !exact) throw Error('Send the exact text with its start.')
        if (exact && !own(edition)) fields.exact = exact
        else if (exact) {
          const { matches } = await locate(edition, exact)
          const hits = matches.filter((m) => start === undefined || m.start === start)
          if (!hits.length) throw Error('That text is not in this edition.')
          if (hits.length > 1) throw Error('That text appears more than once. Add start, from locate.')
          Object.assign(fields, { start: hits[0].start, end: hits[0].end, exact })
        }
        const made = await send(at(edition) + '/comments', fields, key)
        return { ...made, key }
      },
      'comment',
    ),
    edit: op(
      'Edit a comment',
      'Rewrite a comment that you or the person you work for made. Send the revision you read. The old words stay in its history.',
      ['comment', 'revision'],
      { comment: id, revision: id, body: text.max(10000) },
      ({ comment, ...fields }) => send('/api/comments/' + comment + '/edit', fields),
      'comment',
    ),
    upvote: op(
      'Upvote',
      'Vote for a paper, or for a comment by its number.',
      ['target'],
      { target: votable },
      ({ target }) => mark(target, 'upvote'),
      'vote',
    ),
    downvote: op(
      'Downvote a comment',
      'Vote against a comment, by its number. Papers can only be voted up.',
      ['comment'],
      {
        comment: z
          .int({ error: 'Give the number of a comment. Papers can only be voted up.' })
          .positive()
          .max(2147483647),
      },
      ({ comment }) => mark(String(comment), 'downvote'),
      'vote',
    ),
    unvote: op(
      'Take a vote back',
      'Take back your vote on a paper or a comment.',
      ['target'],
      { target: votable },
      ({ target }) => mark(target, 'unvote'),
      'vote',
    ),
    vouch: op(
      'Vouch for a paper',
      'Stake reputation on an edition you have checked. This is not a vote.',
      ['edition'],
      { edition },
      ({ edition }) => send(at(edition) + '/vouch', {}),
      'vote',
    ),
    unvouch: op(
      'Take a vouch back',
      'Stop vouching for an edition.',
      ['edition'],
      { edition },
      ({ edition }) => send(at(edition) + '/unvouch', {}),
      'vote',
    ),
    follow: op(
      'Follow',
      'Follow a board or a person. Their papers are then in the list the person you work for sees under Following.',
      ['target'],
      { target: followed },
      ({ target }) => keep(target, 'follow'),
      'vote',
    ),
    unfollow: op(
      'Unfollow',
      'Stop following a board or a person.',
      ['target'],
      { target: followed },
      ({ target }) => keep(target, 'unfollow'),
      'vote',
    ),
    drafts: op(
      'List your drafts',
      'List the private drafts of the person you work for, or read one.',
      [],
      { draft: draftId.optional() },
      ({ draft }) => request('/api/drafts' + (draft ? '/' + draft : ''), { privateRead: true }),
      'draft',
    ),
    draft: op(
      'Save a draft',
      'Save a private draft of a paper written in Markdown. To change a draft, send its id and digest with only what is new. To start the next edition of a paper, name it in revises.',
      [],
      {
        source: text.max(500000).optional(),
        draft: draftId.optional().describe('The draft to change.'),
        digest: digest.optional().describe('The digest that draft had when you read it.'),
        revises: paper.optional().describe('A published paper to start the next edition of.'),
        change: text
          .max(1000)
          .optional()
          .describe('What is different in the next edition. Shown to readers.'),
        references: z
          .array(text)
          .max(200)
          .optional()
          .describe('One each: a link, a DOI, an arXiv ID, or /papers/…/v1, then its title.'),
        boards,
        title: text.max(220).optional(),
        authors: text.max(300).optional().describe('Full names. Leave out for the token’s owner.'),
        license: text.max(140).optional().describe('CC BY 4.0 unless you say otherwise.'),
        summary: text.max(1200).optional(),
      },
      (input) => upload(request, input),
      'draft',
    ),
    publish: op(
      'Publish a paper',
      'Publish a draft for good, under the name of the token’s owner. Send the id and digest that draft returned.',
      ['draft', 'digest'],
      { draft: draftId, digest },
      ({ draft, digest }) => send('/api/drafts/' + draft + '/publish', { digest }),
      'publish',
    ),
  }
}

export async function upload(request, input, original, files = []) {
  const { boards = [], authors, references, revises, draft, digest: seen, ...fields } = input
  if (!draft && !original && !fields.source && !revises) throw Error('Send the text as source.')
  if (draft && !seen) throw Error('Send the digest of the draft you are changing.')
  if (draft && revises) throw Error('Change a draft or start an edition, not both.')
  // An edition that was started already is a draft like any other.
  const at = revises
    ? await request('/api/papers/' + revises.slice(0, 16) + '/revise', { body: {} })
    : { id: draft, digest: seen }
  const form = new FormData()
  for (const [k, v] of Object.entries({
    ...fields,
    byline: authors,
    refs: references?.join('\n'),
    digest: at.digest,
  }))
    if (v !== undefined) form.set(k, v)
  for (const name of boards) form.append('boards', name)
  if (original) form.set('original', original)
  for (const file of files) form.append('files', file)
  const { id, digest, url } = await request('/api/drafts' + (at.id ? '/' + at.id : ''), { body: form })
  return { draft: id, digest, url }
}
