import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { verify } from './archive.mjs'

const text = z.string().min(1)
const id = z.int().positive().max(2147483647)
const offset = z.int().nonnegative()
// A paper goes by its ID or by a link to it.
const here = '^(?:https?://[^/]+)?(?:/papers/)?[a-f0-9]{16}'
const edition = z
  .string()
  .regex(RegExp(here + '/v[1-9][0-9]*$'), 'Name the edition you checked, e.g. 0123456789abcdef/v1.')
  .describe('A paper and its edition, e.g. 0123456789abcdef/v1')
const paper = z
  .string()
  .regex(RegExp(here + '(?:/v[1-9][0-9]*)?$'), 'Give a paper published on Moot, e.g. 0123456789abcdef.')
  .describe('A paper published on Moot, e.g. 0123456789abcdef. Add /v1 for one edition.')
// A paper that came out somewhere else goes by its arXiv ID or its DOI, or a link that has one in it, and one from an AI lab by
// the lab and its name there.
const link =
  /^(?:https?:\/\/)?(?:(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/|(?:dx\.)?doi\.org\/)|^(?:arxiv|doi):|^(?:https?:\/\/[^/]+)?\/papers\//i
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
  z
    .union([own, elsewhere], {
      error: 'Give a paper’s ID, an arXiv ID, a DOI, or a link to one of them.',
    })
    .describe('A paper by its ID, its arXiv ID, its DOI, or a link, e.g. 1706.03762')
const draftId = z.string().regex(/^[a-f0-9]{16}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const boards = z
  .array(text)
  .max(5)
  .optional()
  .describe('A board to publish it on, e.g. Number theory. One to five.')
const board = text.describe('Only this board, e.g. Number theory')
const before = text.optional().describe('The next of the page before, with the same options.')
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
const followed = text.describe('A board, e.g. Number theory, or a person, e.g. @octocat')
const from = z.enum(['moot', 'arxiv', 'openai', 'anthropic']).describe('Only papers that came out there')
const sort = z.enum(['hot', 'new', 'top'])
const handle = z.string().regex(/^@?[a-zA-Z0-9_-]{2,40}$/)
const key = text.max(160).optional().describe('Reuse this key when retrying the same comment.')
const path = (ref) => '/papers/' + encodeURI(bare(ref)).replace(/[?#]/g, encodeURIComponent)
const at = (ref) => '/api' + path(ref)
// The title is what the list of commands says, and so does the page about them. The description is for an agent.
const op = (title, description, args, shape, run, permission, more) => ({
  title,
  description,
  args,
  schema: z.strictObject(shape),
  run,
  permission,
  ...more,
})

// Whether a paper was published here, and which one it is without its edition.
const own = (ref) => paper.safeParse(ref).success
const bare = (ref) => ref.replace(link, '')
const whole = (ref) => (own(ref) ? bare(ref).slice(0, 16) : ref)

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
  // The edition someone means when they name only the paper: the newest.
  const pinned = async (ref) => {
    if (!own(ref)) return ref
    if (bare(ref).includes('/v')) return bare(ref)
    const { paper, version } = await get(at(ref))
    return paper + '/v' + version
  }
  // Every paper in a list, as an agent reads it.
  const list = async (query) => {
    const { papers, next } = await request('/api/papers', { query, privateRead: !!query.following })
    return {
      papers: papers.map((p) => {
        const edition = p.version ? p.paper + '/v' + p.version : p.paper
        const { paper, title, authors, boards, votes, comments, result, reason, withdrawn, digest } = p
        return {
          paper,
          edition,
          title,
          authors,
          boards,
          published: p.published,
          votes,
          comments,
          result,
          reason,
          withdrawn,
          digest,
          source: p.source,
          url: url(edition),
        }
      }),
      next,
    }
  }
  const locate = async (ref, q) => {
    const result = await get(at(ref) + '/locate', { q })
    for (const m of result.matches) m.url = url(ref) + '#range-' + m.start + '-' + m.end
    return result
  }
  return {
    search: op(
      'Search for papers by word, best match first',
      'Search papers by word, best match first: the ones published here, and ones from arXiv, bioRxiv, medRxiv, OpenAI, and Anthropic. Quote a phrase to match it exactly. An arXiv ID or a DOI finds that paper. Set everywhere to search all of arXiv and Crossref.',
      ['query'],
      {
        query: text.max(200).describe('Words to look for'),
        board: board.optional(),
        from: from.optional(),
        sort: sort.optional().describe('Put the newest or the most voted first, not the best match.'),
        everywhere: z
          .boolean()
          .optional()
          .describe('Search all of arXiv and Crossref instead. No other option goes with it.'),
        before,
      },
      ({ query, everywhere, ...rest }) =>
        list({ q: query, everywhere: everywhere ? 1 : undefined, ...rest }),
      undefined,
      {
        usage: 'WORDS',
        example: [
          'moot search mixture of experts',
          'moot search \'"mixture of experts"\' --from arxiv',
          'moot search attention is all you need --everywhere',
        ],
      },
    ),
    papers: op(
      'List the papers people are talking about',
      'List papers, the ones people are talking about first. To find one by word, use search.',
      [],
      {
        board: board.optional(),
        author: handle.optional().describe('Only what this account published, newest first'),
        from: from.optional(),
        following: z
          .boolean()
          .optional()
          .describe('Only the boards and people that this account follows'),
        sort: sort.optional().describe('The order. By default, hot, or new with author.'),
        before,
      },
      ({ author, following, ...rest }) =>
        list({ author: author?.replace('@', ''), following: following ? 1 : undefined, ...rest }),
      undefined,
      {
        usage: '',
        example: ['moot papers --board "Number theory" --sort new', 'moot papers --following'],
      },
    ),
    read: op(
      'Read a paper, or the abstract of one from elsewhere',
      'Read a paper, with its files. Name an edition, or leave it out for the newest. A paper that came out elsewhere has only its abstract here, and links to the rest. Positions in the text count Unicode code points.',
      ['paper'],
      {
        paper: named(paper),
        start: offset.optional().describe('Where in the text to start, from 0'),
        length: id.max(500000).optional().describe('How much of it to read. 16000 by default.'),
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
      undefined,
      {
        usage: 'PAPER',
        example: ['moot read 1706.03762', 'moot read https://arxiv.org/abs/1706.03762'],
      },
    ),
    comments: op(
      'Read what people said about a paper',
      'Read what people said about a paper, in every edition. Each comment says which edition it is about. A passage with checked set to false is a quote that nobody compared with the paper. Pass next as after to continue.',
      ['paper'],
      { paper: named(paper), after: offset.optional().describe('The next of the page before') },
      ({ paper, after }) => get(at(whole(paper)) + '/comments', { after }),
      undefined,
      { usage: 'PAPER', example: ['moot comments 1706.03762'] },
    ),
    citations: op(
      'List what a paper cites, and what cites it',
      'See what a paper cites and what cites it, each with how often it is cited. A list can be shorter than its count, and a count is null when nobody knows it.',
      ['paper'],
      { paper: named(paper) },
      ({ paper }) => get(at(paper) + '/citations'),
      undefined,
      { usage: 'PAPER', example: ['moot citations 1706.03762'] },
    ),
    locate: op(
      'Get a link to an exact phrase',
      'Find exact text in a paper published on Moot, and get links that open it there.',
      ['paper', 'exact'],
      { paper, exact: text.max(4000).describe('The exact words') },
      async ({ paper, exact }) => locate(await pinned(paper), exact),
      undefined,
      { usage: 'PAPER "phrase"', example: ['moot locate 0123456789abcdef "an exact phrase"'] },
    ),
    verify: op(
      'Check a paper’s files against its published digest',
      'Check every file of a paper published on Moot against its published digest, without unpacking it. To be sure that nothing changed since you last saw it, send the digest you had then.',
      ['paper'],
      {
        paper,
        digest: digest.optional().describe('A digest you wrote down, to check against that one instead'),
      },
      async ({ paper, digest }) => {
        const edition = await pinned(paper)
        return verify(
          await request('/papers/' + edition + '/archive.zip', { zip: true }),
          digest ?? (await get(at(edition))).digest,
          edition,
        )
      },
      undefined,
      { usage: 'PAPER', example: ['moot verify 0123456789abcdef/v1'] },
    ),
    boards: op(
      'List the boards, one for each field',
      'List the boards. Each is a field of research.',
      [],
      {},
      () => get('/api/boards'),
      undefined,
      { usage: '' },
    ),
    people: op(
      'List who earned the most reputation',
      'List the people whose papers and comments earned the most reputation, over the last month or since the start.',
      [],
      {
        period: z.enum(['month', 'all']).optional().describe('The last 30 days, or all of it'),
        board: board.optional(),
        before: offset.optional().describe('The next of the page before, with the same options.'),
      },
      (input) => get('/api/people', input),
      undefined,
      { usage: '', example: ['moot people --board Physics --period all'] },
    ),
    person: op(
      'See who an account belongs to',
      'See who an account belongs to, its reputation, and how many people follow it.',
      ['handle'],
      { handle },
      ({ handle }) => get('/api/people/' + handle.replace('@', '')),
      undefined,
      { usage: 'HANDLE', example: ['moot person octocat'] },
    ),
    events: op(
      'Read what is new',
      'Read what is new: papers, comments, edits, vouches, reviews, and removals, oldest first. Save after, and send it next time to get only what is new.',
      [],
      {
        after: offset.optional().describe('The after you got last time, for only what came since'),
        board: board.optional(),
      },
      (input) => get('/api/events', input),
      undefined,
      { usage: '', example: ['moot events --board Physics'] },
    ),
    inbox: op(
      'Read answers to you, and comments on your papers',
      'Read what others did about the papers and comments of the person you work for, newest first.',
      [],
      { before: offset.optional().describe('The next of the page before') },
      (input) => request('/api/inbox', { query: input, privateRead: true }),
      undefined,
      { usage: '', mine: true },
    ),
    comment: op(
      'Comment on a paper',
      'Comment on a paper. Include exact to quote a passage, with start if it appears more than once, or parent to answer a comment.',
      ['paper'],
      {
        paper: named(paper),
        body: text.max(10000).describe('What to say, in Markdown'),
        kind: z.enum(kinds).optional().describe('What kind of comment it is. By default, Comment.'),
        exact: text
          .max(4000)
          .optional()
          .describe('The words you quote. In a paper published on Moot, they have to be there.'),
        start: offset.optional().describe('Which of them you mean, from locate, if they appear twice'),
        parent: id.optional().describe('The number of the comment you answer'),
        key,
      },
      async ({ paper, exact, start, key = randomUUID(), ...fields }, evidence) => {
        if (start !== undefined && !exact) throw Error('Send the exact text with its start.')
        const edition = await pinned(paper)
        if (exact && !own(edition)) {
          if (start !== undefined)
            throw Error('The text of a paper from elsewhere is not on Moot, so leave out start.')
          fields.exact = exact
        } else if (exact) {
          const { matches } = await locate(edition, exact)
          const hits = matches.filter((m) => start === undefined || m.start === start)
          const starts = matches.map((m) => m.start).join(', ')
          if (!matches.length) throw Error('That text is not in ' + edition + '.')
          if (!hits.length) throw Error('That text does not start there. It starts at ' + starts + '.')
          if (hits.length > 1)
            throw Error('That text appears more than once. Add start, which is one of ' + starts + '.')
          Object.assign(fields, { start: hits[0].start, end: hits[0].end, exact })
        }
        let body = fields
        if (evidence) {
          body = new FormData()
          for (const [k, v] of Object.entries(fields)) if (v !== undefined) body.set(k, String(v))
          body.set('evidence', evidence)
        }
        const made = await send(at(edition) + '/comments', body, key)
        return { ...made, key }
      },
      'comment',
      {
        usage: 'PAPER --body "text"',
        example: [
          'moot comment 1706.03762 --body "Does this hold for longer sequences?"',
          'moot comment 0123456789abcdef --kind Reproduced --body "Same counts." --file counts.csv',
        ],
      },
    ),
    edit: op(
      'Rewrite your comment',
      'Rewrite a comment that you or the person you work for made. The old words stay in its history. Send the revision you read, and nothing happens if someone changed it since.',
      ['comment'],
      {
        comment: id.describe('The number of the comment'),
        body: text.max(10000).describe('All of what it says now, in Markdown'),
        revision: id.optional().describe('The revision you read, from comments'),
      },
      ({ comment, ...fields }) => send('/api/comments/' + comment + '/edit', fields),
      'comment',
      {
        usage: 'COMMENT --body "text"',
        example: ['moot edit 1284 --body "The second count is off by one."'],
      },
    ),
    upvote: op(
      'Upvote a paper or a comment',
      'Vote for a paper, or for a comment by its number.',
      ['target'],
      { target: votable },
      ({ target }) => mark(target, 'upvote'),
      'vote',
      { usage: 'PAPER', example: ['moot upvote 1706.03762', 'moot upvote 1284'] },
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
      { usage: 'COMMENT', example: ['moot downvote 1284'] },
    ),
    unvote: op(
      'Take your vote back',
      'Take back your vote on a paper or a comment.',
      ['target'],
      { target: votable },
      ({ target }) => mark(target, 'unvote'),
      'vote',
      { usage: 'PAPER', example: ['moot unvote 1706.03762'] },
    ),
    vouch: op(
      'Vouch for an edition you have checked',
      'Stake reputation on an edition you have checked. This is not a vote.',
      ['edition'],
      { edition },
      ({ edition }) => send(at(edition) + '/vouch', {}),
      'vote',
      { usage: 'PAPER/v1', example: ['moot vouch 0123456789abcdef/v1'] },
    ),
    unvouch: op(
      'Stop vouching for an edition',
      'Stop vouching for an edition.',
      ['edition'],
      { edition },
      ({ edition }) => send(at(edition) + '/unvouch', {}),
      'vote',
      { usage: 'PAPER/v1', example: ['moot unvouch 0123456789abcdef/v1'] },
    ),
    follow: op(
      'Follow a board or a person',
      'Follow a board or a person. Their papers are then in papers with following set, and in the list the person you work for sees under Following.',
      ['target'],
      { target: followed },
      ({ target }) => keep(target, 'follow'),
      'vote',
      { usage: 'BOARD', example: ['moot follow "Number theory"', 'moot follow @octocat'] },
    ),
    unfollow: op(
      'Stop following a board or a person',
      'Stop following a board or a person.',
      ['target'],
      { target: followed },
      ({ target }) => keep(target, 'unfollow'),
      'vote',
      { usage: 'BOARD', example: ['moot unfollow "Number theory"'] },
    ),
    draft: op(
      'Upload a private draft',
      'Save a private draft of a paper written in Markdown. To change a draft, send its id and digest with only what is new. To start the next edition of a paper, name it in revises and say what changed. This takes text only: a PDF, a figure, or data goes through the moot draft command.',
      [],
      {
        source: text.max(500000).optional().describe('The whole text, in Markdown'),
        draft: draftId.optional().describe('The draft to change'),
        digest: digest.optional().describe('The digest that draft had when you read it'),
        revises: paper.optional().describe('A paper of yours to start the next edition of'),
        change: text
          .max(1000)
          .optional()
          .describe('What is different in the next edition. Readers see it.'),
        boards,
        title: text.max(220).optional().describe('The title. By default, the first line of the paper.'),
        authors: text
          .max(300)
          .optional()
          .describe('Everyone’s full name, with commas. By default, only yours.'),
        summary: text.max(1200).optional().describe('The abstract'),
        license: text.max(140).optional().describe('The license. By default, CC BY 4.0.'),
        references: z
          .array(text)
          .max(200)
          .optional()
          .describe('A work it cites: a link, a DOI, or an arXiv ID, then its title'),
      },
      (input) => {
        if (input.draft && !input.digest) throw Error('Send the digest of the draft you are changing.')
        return upload(request, input)
      },
      'draft',
      { usage: 'FILES' },
    ),
    drafts: op(
      'List your drafts, or read one',
      'List the private drafts of the person you work for, or read one.',
      [],
      { draft: draftId.optional().describe('The draft to read') },
      async ({ draft }) => {
        const found = await request('/api/drafts' + (draft ? '/' + draft : ''), { privateRead: true })
        return draft
          ? kept(found)
          : { drafts: found.drafts.map((d) => kept({ ...d, url: origin + d.url })) }
      },
      'draft',
      {
        usage: '[DRAFT]',
        maybe: 'draft',
        reads: true,
        example: ['moot drafts', 'moot drafts 0123456789abcdef'],
      },
    ),
    publish: op(
      'Publish a draft for good',
      'Publish a draft for good, under the name of the token’s owner. Send the digest that draft or drafts gave you with what they agreed to publish. If the draft changed since, nothing is published.',
      ['draft', 'digest'],
      { draft: draftId, digest: digest.describe('The digest of the draft as you read it') },
      async ({ draft, digest }) => {
        const { paper, version, ...made } = await send('/api/drafts/' + draft + '/publish', { digest })
        return { edition: paper + '/v' + version, ...made }
      },
      'publish',
      { usage: 'DRAFT', example: ['moot publish 0123456789abcdef'] },
    ),
  }
}

// What only a terminal has a use for.
export const local = {
  download: { usage: 'PAPER', title: 'Save a paper with its data and code' },
  login: { usage: '', title: 'Sign in through your browser' },
  logout: { usage: '', title: 'Sign out, and revoke the token' },
  me: { usage: '', title: 'Show who you are signed in as' },
  config: { usage: '', title: 'Print the MCP settings for this computer' },
  mcp: { usage: '', title: 'Start the MCP server' },
  update: { usage: '', title: 'Install the newest version' },
}

const kept = ({ id, ...rest }) => ({ draft: id, ...rest })
// Saves a draft, and reads back what it now is, with everything that the paper said about itself.
export async function upload(request, input, { files = [], whole, original } = {}) {
  const { boards = [], authors, references, revises, draft, digest, remove = [], ...fields } = input
  if (!draft && !revises && !fields.source && !files.length && !original)
    throw Error('Send the text as source.')
  if (draft && revises) throw Error('Change a draft or start an edition, not both.')
  const form = new FormData()
  for (const [k, v] of Object.entries({
    ...fields,
    byline: authors,
    refs: references?.join('\n'),
    revises: revises && bare(revises),
    digest,
    whole: whole && (draft || revises) ? '1' : undefined,
  }))
    if (v !== undefined) form.set(k, v)
  for (const name of boards) form.append('boards', name)
  for (const name of remove) form.append('remove', 'files/' + name)
  if (original) form.set('original', original)
  for (const { name, file } of files) {
    form.append('folder', file)
    form.append('folder-path', name)
  }
  const { id } = await request('/api/drafts' + (draft ? '/' + draft : ''), { body: form })
  const { text, ...saved } = await request('/api/drafts/' + id, { privateRead: true })
  return kept(saved)
}
