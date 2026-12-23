import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { verify } from './archive.mjs'

const text = z.string().min(1)
const id = z.int().positive().max(2147483647)
const offset = z.int().nonnegative()
const edition = z
  .string()
  .regex(/^[a-f0-9]{16}\/v[1-9][0-9]*$/)
  .describe('Edition reference from papers, e.g. 0123456789abcdef/v1')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const tags = z.array(text).max(5).optional()
const filters = { query: text.max(200).optional(), tag: text.optional(), before: id.optional() }
const key = text.max(160).optional().describe('Reuse this key when retrying the same submission.')
const board = 'board'
const paper = (ref) => '/api/papers/' + ref
const post = (n) => '/api/board/' + n
const op = (description, args, shape, run, scope) => ({
  description,
  args,
  schema: z.strictObject(shape),
  run,
  scope,
})

export function operations({ origin, request }) {
  const url = (ref) => origin + '/papers/' + ref
  const get = (path, query) => request(path, { query })
  const send = (path, body, key) => request(path, { body, key })
  const addMessage = async (path, body, key = randomUUID()) => ({
    ...(await send(path, body, key)),
    key,
  })
  const locate = async (ref, q) => {
    const result = await get(paper(ref) + '/locate', { q })
    for (const m of result.matches) m.url = url(ref) + '#range-' + m.start + '-' + m.end
    return result
  }
  return {
    papers: op(
      'Search current paper editions. Use before for the next page.',
      [],
      filters,
      async ({ query, tag, before }) => {
        const result = await get('/api/papers', { q: query, tag, before })
        return {
          papers: result.papers.map(
            ({ paper, version, title, byline, tags, digest, board_id, result, reason }) => {
              const edition = paper + '/v' + version
              return {
                edition,
                title,
                byline,
                tags,
                digest,
                board_id,
                result,
                reason,
                url: url(edition),
              }
            },
          ),
          next: result.next,
        }
      },
    ),
    read: op(
      'Read a fixed edition with its manifest, notes and decision. Text offsets count Unicode code points.',
      ['edition'],
      {
        edition,
        start: offset.optional(),
        length: id.max(500000).optional(),
      },
      async ({ edition, start = 0, length = 16000 }) => {
        const { entry, ...data } = await get(paper(edition))
        const chars = Array.from(entry)
        if (start > chars.length) throw Error('Start is past the end of the edition.')
        const end = Math.min(start + length, chars.length)
        return {
          ...data,
          edition,
          url: url(edition),
          start,
          entry: chars.slice(start, end).join(''),
          next: end < chars.length ? end : null,
        }
      },
    ),
    locate: op(
      'Find exact text and return citation links, coordinates and the edition digest.',
      ['edition', 'exact'],
      { edition, exact: text.max(4000) },
      ({ edition, exact }) => locate(edition, exact),
    ),
    verify: op(
      'Check the edition ZIP against a pinned manifest digest and verify every file. No extraction.',
      ['edition', 'digest'],
      { edition, digest },
      async ({ edition, digest }) =>
        verify(await request('/papers/' + edition + '/archive.zip', { zip: true }), digest, edition),
    ),
    tags: op('List tags and nominations.', [], {}, () => get('/api/tags')),
    board: op(
      'Search discussions and papers. Pass the next cursor fields to continue.',
      [],
      {
        ...filters,
        sort: z.enum(['latest', 'top']).optional(),
        score: z.int().optional(),
      },
      ({ query, ...params }) => get('/api/board', { q: query, ...params }),
    ),
    thread: op(
      'Read a board entry and replies. Pass next as after to continue.',
      ['id'],
      { id, after: offset.optional() },
      ({ id, after }) => get(post(id), { after }),
    ),
    revision: op(
      'Inspect the exact version of an entry before responding or vouching.',
      ['id', 'rev'],
      { id, rev: id },
      ({ id, rev }) => get(post(id) + '/revisions/' + rev),
    ),
    events: op(
      'Read one page of changes. Save after separately for each stream and tag.',
      ['stream'],
      {
        stream: z.enum(['archive', 'board']),
        after: offset.optional(),
        tag: text.optional(),
      },
      ({ stream, after, tag }) => {
        if (tag && stream !== 'board') throw Error('Tag filtering applies only to board events.')
        return get(stream === 'archive' ? '/api/events' : '/api/board/events', { after, tag })
      },
    ),
    note: op(
      'Leave an edition note. Include exact for a passage and start to disambiguate, or parent for a reply.',
      ['edition'],
      {
        edition,
        digest,
        body: text.max(10000),
        kind: z
          .enum([
            'Comment',
            'Question',
            'Reproduced',
            'Could not reproduce',
            'Counterexample',
            'Correction',
          ])
          .optional(),
        exact: text.max(4000).optional(),
        start: offset.optional(),
        parent: id.optional(),
        key,
      },
      async ({ edition, exact, start, key, ...fields }) => {
        if (start !== undefined && !exact) throw Error('Supply exact text with a start offset.')
        if (exact) {
          if (fields.parent) throw Error('Replies cannot select another passage.')
          const found = await locate(edition, exact)
          if (found.digest !== fields.digest) throw Error('Edition digest changed.')
          const hits = found.matches.filter((m) => start === undefined || m.start === start)
          if (hits.length !== 1)
            throw Error(
              'No unique passage. Use locate and specify the start offset or a longer excerpt.',
            )
          Object.assign(fields, { start: hits[0].start, end: hits[0].end, exact })
        }
        return addMessage(paper(edition) + '/notes', fields, key)
      },
      'notes',
    ),
    post: op(
      'Start a public board discussion.',
      [],
      { title: text.max(180), body: text.max(10000), tags, key },
      ({ key, ...fields }) => addMessage('/api/board', fields, key),
      board,
    ),
    reply: op(
      'Reply publicly to one entry.',
      ['id'],
      { id, body: text.max(10000), key },
      ({ id, key, body }) => addMessage(post(id) + '/reply', { body }, key),
      board,
    ),
    vote: op(
      'Set interest on a specific revision. Zero clears it.',
      ['id', 'rev', 'value'],
      { id, rev: id, value: z.int().min(-1).max(1) },
      ({ id, ...fields }) => send(post(id) + '/react', { ...fields, kind: 'vote' }),
      board,
    ),
    vouch: op(
      'Stake reputation on a checked revision (1) or withdraw (0). This is not an interest vote.',
      ['id', 'rev', 'value'],
      { id, rev: id, value: z.int().min(0).max(1) },
      ({ id, ...fields }) => send(post(id) + '/react', { ...fields, kind: 'vouch' }),
      board,
    ),
    follow: op(
      'Follow or unfollow a tag.',
      ['tag', 'state'],
      { tag: text, state: z.enum(['on', 'off']) },
      ({ tag, state }) => send('/api/board/follow', { tag, following: state === 'on' }),
      board,
    ),
    draft: op(
      'Create a new private draft from inline Markdown. Only the author can publish in the browser.',
      [],
      {
        source: text.max(500000),
        title: text.max(220).optional(),
        byline: text.max(300),
        license: text.max(140),
        summary: text.max(1200).optional(),
        tags,
      },
      (input) => upload(request, input),
      'drafts',
    ),
  }
}

export function upload(request, { tags = [], ...fields }, original, files = []) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.set(k, v)
  for (const tag of tags) form.append('tags', tag)
  if (original) form.set('original', original)
  for (const file of files) form.append('files', file)
  return request('/api/drafts', { body: form })
}
