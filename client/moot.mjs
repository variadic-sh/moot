#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import { z } from 'zod'
import { connect, verify } from './archive.mjs'
import { local as here, operations, upload } from './operations.mjs'
import { gather } from './files.mjs'
import { installed, launch, update } from './install.mjs'
import { login, logout } from './account.mjs'
import metadata from './package.json' with { type: 'json' }

// A list is given by repeating one of it.
const several = { boards: 'board', references: 'reference', files: 'file' }
const script = fileURLToPath(import.meta.url)
const { version } = metadata

const decided = (item) =>
  item.withdrawn
    ? 'Withdrawn: ' + item.withdrawn.reason
    : item.result && (item.result === 'overturned' ? 'Overturned: ' : 'Supported: ') + item.reason
const joined = (...parts) => parts.filter(Boolean).join('  ')
const many = (n, one, more) => n + ' ' + (n === 1 ? one : more)
// What you do with it first comes first.
const groups = {
  'Find papers': [
    ...['search', 'papers', 'read', 'comments', 'citations', 'locate', 'download', 'verify'],
  ],
  'Boards and people': ['boards', 'people', 'person', 'events'],
  'Take part': [
    ...['comment', 'edit', 'upvote', 'downvote', 'unvote', 'vouch', 'unvouch', 'follow', 'unfollow'],
    'inbox',
  ],
  Publish: ['draft', 'drafts', 'publish'],
  'Set up': ['login', 'logout', 'me', 'config', 'mcp', 'update'],
}
// The commands that never reach the site's own operations.
const around = {
  login: 'MOOT_TOKEN, when it is set, is used instead.',
  logout: '',
  config: 'Paste it into the settings of any agent that takes MCP servers.',
  mcp: 'Your agent starts this by itself. An agent can write once you sign in.',
  update: '',
}
class Misused extends Error {}

const voted = ({ points, vote }) =>
  many(points, 'point', 'points') +
  '. ' +
  ({ up: 'You upvoted it.', down: 'You downvoted it.' }[vote] ?? 'You have no vote on it.')
const vouched = ({ backers, vouched }) =>
  (vouched ? 'You vouch for it. ' : 'You don’t vouch for it. ') +
  many(backers, 'person does.', 'people do.')
const follows = ({ following }) => (following ? 'You follow it now.' : 'You don’t follow it.')
// Everything someone needs to see before a paper is there for good.
function review(d) {
  const named = (role) => d.files.filter((f) => f.role === role).map((f) => f.name.replace(/^\w+\//, ''))
  const linked = d.references.filter((r) => r.target).length
  const about = [
    ['Edition', d.version > 1 && d.version + '. ' + d.change],
    ['Boards', d.boards.join(', ') || 'None yet'],
    ['License', d.license],
    ['Abstract', d.summary.replace(/\s+/g, ' ')],
    [
      'References',
      d.references.length &&
        d.references.length + (linked < d.references.length ? ', ' + linked + ' of them linked' : ''),
    ],
    ['Paper', named('original')[0] ?? 'Markdown, sent as text'],
    ...named('attachment').map((name, i) => [i ? '' : 'With it', name]),
    ...(d.left ?? []).map((name, i) => [i ? '' : 'Left out', name]),
    ['Preview', d.url],
  ]
  return [
    d.title,
    d.authors,
    '',
    ...about.filter(([, what]) => what).map(([name, what]) => name.padEnd(12) + what),
  ].join('\n')
}
const answers = {
  draft: (d) =>
    review(d) +
    '\n\n' +
    (d.boards.length
      ? 'To publish it: moot publish ' + d.draft
      : 'It needs a board before you can publish it:\n  moot draft --draft ' +
        d.draft +
        ' --board "Number theory"'),
  publish: ({ url }) => url,
  upvote: voted,
  downvote: voted,
  unvote: voted,
  vouch: vouched,
  unvouch: vouched,
  follow: follows,
  unfollow: follows,
  citations: ({ cites, cited_by }) =>
    [
      ['Cites ', cites],
      ['Cited by ', cited_by],
    ]
      .map(([name, { count, papers }]) =>
        [
          name +
            (count == null
              ? 'an unknown number, because the index did not answer'
              : count + (count > papers.length ? ', of which these are ' + papers.length : '')),
          ...papers.map(
            (p) =>
              '  ' +
              joined(
                p.paper,
                p.title,
                p.authors,
                p.published?.slice(0, 4),
                p.citations != null && 'cited ' + many(p.citations, 'time', 'times'),
              ),
          ),
        ].join('\n'),
      )
      .join('\n\n'),
  verify: ({ edition, files, digest }) =>
    many(files, 'file', 'files') + ' checked. ' + edition + ' matches the digest ' + digest,
  download: ({ output, files }) =>
    'Saved ' + output + ', with ' + many(files, 'file', 'files') + ' checked.',
  me: ({ handle, name, token, permissions, expires }) =>
    [
      joined('@' + handle, name),
      'Token    ' + token,
      'Can      ' + (permissions.join(', ') || 'read'),
      'Expires  ' + (expires?.slice(0, 10) ?? 'never'),
    ].join('\n'),
}
// The same command again, for what comes after. A word that a shell would split goes in quotes.
const quoted = (word) =>
  /^[\w@%+=:,./~-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'"
function onward([name, ...argv], flag, next) {
  const kept = []
  for (let i = 0; i < argv.length; i++)
    if (argv[i] === '--' + flag) i++
    else if (!argv[i].startsWith('--' + flag + '=')) kept.push(argv[i])
  return ['Next: moot', name, ...kept.map(quoted), '--' + flag, quoted(String(next))].join(' ')
}
function print(data, command, typed) {
  if (Object.hasOwn(answers, command)) return answers[command](data)
  const lines = (list, none, next, flag) =>
    (list.join('\n') || none) + (next == null ? '' : '\n\n' + onward(typed, flag, next))
  if (Array.isArray(data.papers))
    return lines(
      data.papers.map((p) => joined(p.edition, p.title, p.authors, p.boards.join(', '), decided(p))),
      'No papers.',
      data.next,
      'before',
    )
  if (data.drafts)
    return lines(
      data.drafts.map((d) => joined(d.draft, d.title, d.version > 1 && 'edition ' + d.version)),
      'No drafts.',
    )
  if (data.draft) return review(data) + '\n\n' + data.text
  if (data.text !== undefined)
    return [
      data.title,
      data.authors,
      data.boards.join(', '),
      ...(decided(data) ? [decided(data)] : []),
      data.url,
      ...(data.digest ? ['Digest ' + data.digest] : [data.source, data.pdf]).filter(Boolean),
      '',
      data.text,
      ...(data.next == null ? [] : ['', onward(typed, 'start', data.next)]),
    ].join('\n')
  if (data.comments)
    return lines(
      data.comments.map((n) =>
        [
          joined(
            String(n.id) + (n.revision > 1 ? ' (revision ' + n.revision + ')' : ''),
            n.version && 'v' + n.version,
            (n.agent ? n.agent + ' for ' : '') + '@' + n.handle,
            n.kind === 'Comment' ? '' : n.kind,
            n.parent && 'answers ' + n.parent,
            n.votes && many(n.votes, 'point', 'points'),
          ),
          ...(n.passage
            ? [
                '  > ' + n.passage.exact.replaceAll('\n', ' '),
                ...(n.passage.checked ? [] : ['  (Nobody checked that the paper says this.)']),
              ]
            : []),
          '  ' + (n.removed ?? n.body).replaceAll('\n', '\n  '),
          ...(n.evidence ? ['  File: ' + n.evidence] : []),
        ].join('\n'),
      ),
      'No comments.',
      data.next,
      'after',
    )
  if (data.matches)
    return [
      ...(data.matches.length ? [] : ['No exact matches.']),
      ...data.matches.map(
        (m) => 'Line ' + m.line + ', column ' + m.column + '  start ' + m.start + '  ' + m.url,
      ),
      ...(data.more ? ['There are more matches. Try a longer phrase.'] : []),
    ].join('\n')
  if (data.inbox)
    return lines(
      data.inbox.map((n) =>
        [
          joined(
            (n.agent ? n.agent + ' for ' : '') + '@' + n.handle,
            n.result ??
              {
                answer: 'answered you',
                comment: 'commented',
                vouch: 'vouched',
                paper: 'published edition ' + n.version,
                withdrawal: 'withdrew it',
                invitation: 'invited you to be a co-author',
                joined: 'joined as a co-author',
              }[n.kind] ??
              n.kind,
            n.paper + (n.version ? '/v' + n.version : ''),
            n.title,
            n.comment && 'comment ' + n.comment,
          ),
          ...(n.body ? ['  ' + n.body.replaceAll('\n', '\n  ')] : []),
        ].join('\n'),
      ),
      'Nothing yet.',
      data.next,
      'before',
    )
  if (data.boards)
    return data.boards
      .map((b) => joined(b.slug.padEnd(28), b.name.padEnd(28), String(b.papers)))
      .join('\n')
  if (data.people)
    return lines(
      data.people.map((p) =>
        joined(p.place + '.', '@' + p.handle, p.name, '+' + p.earned, p.reputation + ' reputation'),
      ),
      'Nobody yet.',
      data.next,
      'before',
    )
  if (data.handle && data.papers !== undefined)
    return joined(
      '@' + data.handle,
      data.name,
      data.orcid && 'ORCID ' + data.orcid,
      data.level,
      data.reputation + ' reputation',
      many(data.followers, 'follower', 'followers'),
      data.papers + (data.papers === 1 ? ' paper' : ' papers'),
      data.comments + (data.comments === 1 ? ' comment' : ' comments'),
    )
  if (data.events)
    return lines(
      data.events.map((e) =>
        joined(
          e.created.slice(0, 16).replace('T', ' '),
          (e.agent ? e.agent + ' for ' : '') + '@' + e.handle,
          e.kind,
          e.paper + (e.version ? '/v' + e.version : ''),
          e.comment && 'comment ' + e.comment,
        ),
      ),
      'Nothing new.',
      data.after,
      'after',
    )
  if (data.url) return data.url
  return JSON.stringify(data, null, 2)
}

// Asks before something that cannot be undone. Without anyone to ask, nothing happens.
async function agreed(question) {
  const ask = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await ask.question(question)).trim())
  } finally {
    ask.close()
  }
}

async function main(typed) {
  let [name, ...argv] = typed
  if (['version', '-v', '--version'].includes(name)) return console.log('moot ' + version)
  const client = connect()
  const commands = operations(client)
  const local = {
    download: {
      ...here.download,
      args: ['paper'],
      schema: z.strictObject({
        paper: commands.verify.schema.shape.paper,
        output: z.string().min(1).optional().describe('Where to save it'),
        digest: commands.verify.schema.shape.digest,
      }),
      maybe: 'output',
      example: ['moot download 0123456789abcdef', 'moot download 0123456789abcdef/v1 paper.zip'],
      async run({ paper, output, digest }) {
        const found = await client.request('/api' + new URL(paper, client.origin + '/papers/').pathname),
          edition = found.paper + '/v' + found.version
        output ??= edition.replace('/', '-') + '.zip'
        const bytes = await client.request('/papers/' + edition + '/archive.zip', { zip: true })
        const result = verify(bytes, digest ?? found.digest, edition)
        await writeFile(output, bytes, { flag: 'wx' }).catch((e) => {
          throw e.code === 'EEXIST' ? Error(output + ' is there already. Give another name.') : e
        })
        return { ...result, output }
      },
    },
    draft: {
      ...commands.draft,
      args: ['paths'],
      few: true,
      schema: commands.draft.schema.omit({ source: true, digest: true }).extend({
        paths: z.array(z.string().min(1)),
        paper: z.string().min(1).optional().describe('Which file is the paper, if several could be'),
        remove: z.array(z.string().min(1)).optional().describe('A file to take out of the draft'),
      }),
      example: [
        'moot draft lattice --board "Number theory"',
        'moot draft paper.md counts.csv figures/plot.png',
        'moot draft --draft 0123456789abcdef --title "A shorter proof"',
        'moot draft lattice --revises 0123456789abcdef --change "Fixed a sign"',
      ],
      async run({ paths, ...data }) {
        if (!paths.length && !data.draft) throw new Misused('Name a file, a folder, or a zip.')
        const { files, whole, left } = paths.length ? await gather(paths) : {}
        // A person changes what they see. An agent that was given a digest changes only what it read.
        if (data.draft)
          data.digest = (await client.request('/api/drafts/' + data.draft, { privateRead: true })).digest
        const alone = files?.length === 1 && files[0].file
        const saved = await upload(
          client.request,
          data,
          alone && /\.zip$/i.test(alone.name) ? { original: alone, whole } : { files, whole },
        )
        return { ...saved, left }
      },
    },
    comment: {
      ...commands.comment,
      schema: commands.comment.schema.extend({
        file: z.string().min(1).optional().describe('A file that backs it up'),
      }),
      async run({ file, ...input }) {
        const evidence = file && new File([await readFile(file)], basename(file))
        return commands.comment.run(input, evidence)
      },
    },
    publish: {
      ...commands.publish,
      args: ['draft'],
      schema: commands.publish.schema.extend({
        digest: commands.publish.schema.shape.digest
          .optional()
          .describe('Publish without asking, if the draft is still the one with this digest'),
      }),
      async run({ draft, digest }, json) {
        if (!digest) {
          const seen = await commands.drafts.run({ draft })
          if (!json) console.log(clean(review(seen)) + '\n')
          if (!seen.boards.length)
            throw Error('Choose a board first: moot draft --draft ' + draft + ' --board "Number theory"')
          if (json || !process.stdin.isTTY || !process.stdout.isTTY)
            throw Error(
              'Nothing is published yet. Once its author agrees, run: moot publish ' +
                draft +
                ' --digest ' +
                seen.digest,
            )
          if (!(await agreed('It stays up for good, under your name. Publish it? [y/N] ')))
            throw Error('Nothing was published.')
          digest = seen.digest
        }
        return commands.publish.run({ draft, digest })
      },
    },
    me: {
      ...here.me,
      args: [],
      schema: z.strictObject({}),
      run: () => client.request('/api/me', { privateRead: true }),
    },
  }
  const available = { ...commands, ...local }
  if (['help', '-h', '--help'].includes(name) && argv.length) {
    name = argv[0]
    argv = ['--help']
  }
  if (!name || ['help', '-h', '--help'].includes(name)) {
    console.log('Usage: moot <command> [options]')
    for (const [group, names] of Object.entries(groups)) {
      console.log('\n' + group)
      for (const n of names) console.log('  ' + n.padEnd(12) + (available[n] ?? here[n]).title)
    }
    return console.log(
      '\nPAPER is an arXiv ID, a DOI, a link, or the ID of a paper published on Moot.\nFor the options of one command, run moot help <command>.',
    )
  }
  if (Object.hasOwn(around, name)) {
    const options = {
      help: { type: 'boolean', short: 'h' },
      ...(name === 'config' && { json: { type: 'boolean' } }),
    }
    if (parseArgs({ args: argv, options }).values.help)
      return console.log(
        [
          here[name].title + '.',
          '',
          'Usage: moot ' + name,
          ...(around[name] ? ['', around[name]] : []),
        ].join('\n'),
      )
  }
  if (name === 'login' || name === 'logout') {
    const { handle, permissions, revoked } = await (name === 'login' ? login : logout)(client)
    if (process.env.MOOT_TOKEN) console.error('MOOT_TOKEN is set, so that token is used instead.')
    if (revoked === false)
      throw Error(
        'Signed out here, but Moot did not answer, so the token may still work. Revoke it at ' +
          client.origin +
          '/settings#tokens.',
      )
    return console.log(
      name === 'login'
        ? '\nSigned in as @' + handle + '. Allowed: ' + permissions.join(', ') + '.'
        : handle
          ? 'Signed out @' + handle + '.'
          : 'You were not signed in.',
    )
  }
  if (name === 'config') {
    const moot = { ...launch(installed(script), script), env: { MOOT_URL: client.origin } }
    return console.log(JSON.stringify({ mcpServers: { moot } }, null, 2))
  }
  if (name === 'mcp') return (await import('./mcp.mjs')).serve(client, commands)
  if (name === 'update') {
    const how = {
      npm: `Installed with npm. To update: npm install --global ${metadata.name}@latest`,
      homebrew: 'Installed with Homebrew. To update: brew upgrade moot',
      checkout: 'Running from a checkout. To update: git pull',
    }[installed(script)]
    if (how) return console.log(how)
    const result = await update({ version })
    return console.log(
      result.updated
        ? 'Updated moot ' + version + ' to ' + result.version + '.'
        : 'moot ' + version + ' is the newest version.',
    )
  }
  if (!Object.hasOwn(available, name))
    throw new Misused('There is no command called ' + name + '. See moot --help.')
  const op = available[name],
    { args, maybe, few } = op,
    { shape } = op.schema
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    rows = []
  for (const [field, schema] of Object.entries(shape)) {
    if (args.includes(field) || field === maybe) continue
    const type = schema.isOptional() ? schema.unwrap() : schema,
      switched = type.type === 'boolean',
      flag = several[field] ?? (type.type === 'array' ? field.replace(/s$/, '') : field)
    // Everything is let in twice, so that the second is not quietly the one that counts.
    options[flag] = { type: switched ? 'boolean' : 'string', multiple: true }
    const what =
      type.type === 'enum'
        ? type.options.map((o) => (/ /.test(o) ? '"' + o + '"' : o)).join('|')
        : flag.toUpperCase()
    rows.push([
      '--' + flag + (switched ? '' : ' ' + what),
      [
        schema.description ?? type.description,
        type.type === 'array' && 'Repeat it for more.',
        !schema.isOptional() && 'Required.',
      ]
        .filter(Boolean)
        .map((said) => (/[.!?]$/.test(said) ? said : said + '.'))
        .join(' '),
    ])
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    rows.push(['--json', 'Print JSON.'])
    return console.log(
      [
        op.title + '.',
        '',
        'Usage: moot ' + [name, op.usage, '[options]'].filter(Boolean).join(' '),
        '',
        'Options:',
        // One that is long puts what it does under it.
        ...rows.map(
          ([flag, said]) =>
            '  ' + (flag.length > 24 ? flag + '\n' + ' '.repeat(28) : flag.padEnd(26)) + said,
        ),
        ...(op.example ? ['', 'Examples:', ...op.example.map((line) => '  ' + line)] : []),
      ].join('\n'),
    )
  }
  let parsed
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true })
  } catch (e) {
    throw new Misused(e.message.split('. ')[0] + '. See moot ' + name + ' --help.')
  }
  const { json, help, ...given } = parsed.values,
    { positionals } = parsed,
    usage = 'Usage: moot ' + name + ' ' + op.usage + '. See moot ' + name + ' --help.',
    raw = {}
  // What was searched for needs no quotes, and neither does a list of files.
  if (few) raw[args[0]] = positionals
  else if (name === 'search') raw.query = positionals.join(' ')
  else {
    if (positionals.length < args.length || positionals.length > args.length + (maybe ? 1 : 0))
      throw new Misused(usage)
    for (const [i, value] of positionals.entries()) raw[args[i] ?? maybe] = value
  }
  if (name === 'search' && !raw.query) throw new Misused(usage)
  for (const [field, schema] of Object.entries(shape)) {
    const type = schema.isOptional() ? schema.unwrap() : schema,
      flag = several[field] ?? (type.type === 'array' ? field.replace(/s$/, '') : field)
    if (given[flag]) {
      if (type.type !== 'array' && given[flag].length > 1) throw new Misused('Give --' + flag + ' once.')
      raw[field] = type.type === 'array' ? given[flag] : given[flag][0]
    }
    if (type.type === 'number' && raw[field] !== undefined)
      raw[field] = /^\d+$/.test(raw[field]) ? Number(raw[field]) : NaN
  }
  const data = await op.run(op.schema.parse(raw), json)
  console.log(json ? JSON.stringify(data) : clean(print(data, name, typed)))
}
// What a paper or a comment says cannot move the cursor or clear the screen.
function clean(text) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}
main(process.argv.slice(2)).catch((e) => {
  const wrong = e instanceof z.ZodError,
    message = (
      wrong
        ? e.issues
            .map((i) => (/^Invalid|^Too/.test(i.message) ? i.path.join('.') + ': ' : '') + i.message)
            .join('; ')
        : e.message
    ).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const { status, retry_after } = e
  console.error(
    process.argv.includes('--json')
      ? JSON.stringify({ error: message, status, retry_after })
      : 'moot: ' + message + (retry_after ? ' Try again in ' + retry_after + ' seconds.' : ''),
  )
  // As most commands have it: 2 when it was typed wrong, and 1 when it did not work.
  process.exitCode = wrong || e instanceof Misused ? 2 : 1
})
