#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import { z } from 'zod'
import { connect, verify } from './archive.mjs'
import { operations, upload } from './operations.mjs'
import { installed, launch, update } from './install.mjs'
import { login, logout } from './account.mjs'
import metadata from './package.json' with { type: 'json' }

// A list is given by repeating one of it.
const several = { boards: 'board', references: 'reference' }
const script = fileURLToPath(import.meta.url)
const { version } = metadata

const decided = (item) =>
  item.withdrawn
    ? 'Withdrawn: ' + item.withdrawn.reason
    : item.result && (item.result === 'overturned' ? 'Overturned: ' : 'Supported: ') + item.reason
const joined = (...parts) => parts.filter(Boolean).join('  ')
const many = (n, one, more) => n + ' ' + (n === 1 ? one : more)
// The commands that never reach the site's own operations.
const around = {
  login: 'Sign in through your browser, and choose what this command and your agents may do.',
  logout: 'Sign out, and revoke the token.',
  config: 'Print MCP configuration for an agent.',
  mcp: 'Start the MCP server. An agent can write once you sign in.',
  update: 'Install the newest version.',
}
// What to type for an argument: the few values it takes, or its name.
function choices({ type, options, minValue: low, maxValue: high }) {
  if (type === 'enum') return options
  if (type !== 'number' || !(high - low < 3)) return
  return Array.from({ length: high - low + 1 }, (_, i) => String(high - i))
}
const typed = (name, schema) => '<' + (choices(schema)?.join('|') ?? name) + '>'

const answers = {
  vote: ({ points, vote }) =>
    many(points, 'point', 'points') +
    '. ' +
    ({ 1: 'You voted for it.', '-1': 'You voted against it.' }[vote] ?? 'You have no vote on it.'),
  vouch: ({ backers, vouched }) =>
    (vouched ? 'You vouch for it. ' : 'You don’t vouch for it. ') +
    many(backers, 'person does.', 'people do.'),
  follow: ({ following }) => (following ? 'You follow it now.' : 'You don’t follow it.'),
  citations: ({ cites, cited_by }) =>
    [
      ['Cites ', cites],
      ['Cited by ', cited_by],
    ]
      .map(([name, { count, papers }]) =>
        [
          name + count,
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
  verify: ({ edition, files }) =>
    many(files, 'file', 'files') + ' checked. ' + edition + ' is what was published.',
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
function print(data, command) {
  if (Object.hasOwn(answers, command)) return answers[command](data)
  const lines = (list, none, next, flag) =>
    (list.join('\n') || none) + (next == null ? '' : '\n\nContinue with --' + flag + ' ' + next)
  if (Array.isArray(data.papers))
    return lines(
      data.papers.map((p) => joined(p.edition, p.title, p.authors, p.boards.join(', '), decided(p))),
      'No papers.',
      data.next,
      'before',
    )
  if (data.drafts)
    return lines(
      data.drafts.map((d) => joined(d.id, d.title, d.version > 1 && 'edition ' + d.version, d.digest)),
      'No drafts.',
    )
  if (data.text !== undefined)
    return [
      data.title,
      data.authors,
      data.boards.join(', '),
      ...(decided(data) ? [decided(data)] : []),
      data.url,
      ...(data.digest ? [data.digest] : [data.source, data.pdf]).filter(Boolean),
      '',
      data.text,
      ...(data.next == null ? [] : ['', 'Continue with --start ' + data.next]),
    ].join('\n')
  if (data.comments)
    return lines(
      data.comments.map((n) =>
        [
          joined(
            String(n.id) + (n.revision > 1 ? ' (revision ' + n.revision + ')' : ''),
            (n.agent ? n.agent + ' for ' : '') + '@' + n.handle,
            n.kind === 'Comment' ? '' : n.kind,
            n.parent && 'answers ' + n.parent,
          ),
          ...(n.passage ? ['  > ' + n.passage.exact.replaceAll('\n', ' ')] : []),
          '  ' + n.body.replaceAll('\n', '\n  '),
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
  if (data.draft)
    return data.url + '\n\nTo publish it: openken publish ' + data.draft + ' ' + data.digest
  if (data.url) return data.url
  return JSON.stringify(data, null, 2)
}

async function files(paths) {
  let size = 0
  const result = []
  for (const path of paths) {
    const info = await stat(path)
    size += info.size
    if (!info.isFile() || size > 48 * 1024 * 1024)
      throw Error('Choose regular files totalling at most 48 MB.')
    result.push(new File([await readFile(path)], basename(path)))
  }
  return result
}

async function main([name, ...argv]) {
  if (['version', '-v', '--version'].includes(name)) return console.log('openken ' + version)
  const client = connect()
  const commands = operations(client)
  const ref = commands.locate.schema.shape.edition
  const local = {
    download: {
      description: 'Save an edition as a zip, after checking every file in it.',
      args: ['edition', 'output'],
      schema: z.strictObject({
        edition: ref,
        output: z.string().min(1),
        digest: commands.verify.schema.shape.digest.optional(),
      }),
      async run({ edition, output, digest }) {
        const expected = digest ?? (await client.request('/api/papers/' + edition)).digest
        const bytes = await client.request('/papers/' + edition + '/archive.zip', { zip: true })
        const result = verify(bytes, expected, edition)
        await writeFile(output, bytes, { flag: 'wx' })
        return { ...result, output }
      },
    },
    draft: {
      description:
        'Upload a private draft from a PDF, Markdown, or text file, or a zip with everything in it. Repeat --file for its data, code, and figures.',
      args: ['path'],
      schema: commands.draft.schema
        .omit({ source: true })
        .extend({ path: z.string().min(1), file: z.array(z.string()).max(40).optional() }),
      async run({ path, file = [], ...data }) {
        const [original, ...attachments] = await files([path, ...file])
        return upload(client.request, data, original, attachments)
      },
    },
  }
  local.me = {
    description: 'Show who you are signed in as, and what this command may do.',
    args: [],
    schema: z.strictObject({}),
    run: () => client.request('/api/me', { privateRead: true }),
  }
  const available = { ...commands, ...local }
  if (!name || ['help', '-h', '--help'].includes(name)) {
    console.log('OpenKen   ' + client.origin + '\n\nUsage: openken <command> [arguments] [--json]\n')
    for (const [n, op] of Object.entries(available)) console.log(n.padEnd(12) + op.description)
    for (const [n, description] of Object.entries(around)) console.log(n.padEnd(12) + description)
    return console.log('\nFor one command, run openken <command> --help.')
  }
  if (Object.hasOwn(around, name)) {
    const options = {
      help: { type: 'boolean', short: 'h' },
      ...(name === 'config' && { json: { type: 'boolean' } }),
    }
    if (parseArgs({ args: argv, options }).values.help)
      return console.log(
        around[name] +
          '\nopenken ' +
          name +
          (name === 'login' ? '\n\nOPENKEN_TOKEN, when it is set, is used instead.' : ''),
      )
  }
  if (name === 'login' || name === 'logout') {
    const { handle, permissions } = await (name === 'login' ? login : logout)(client)
    if (process.env.OPENKEN_TOKEN) console.error('OPENKEN_TOKEN is set, so that token is used instead.')
    return console.log(
      name === 'login'
        ? '\nSigned in as @' + handle + '. Allowed: ' + permissions.join(', ') + '.'
        : handle
          ? 'Signed out @' + handle + '.'
          : 'You were not signed in.',
    )
  }
  if (name === 'config') {
    const openken = { ...launch(installed(script), script), env: { OPENKEN_URL: client.origin } }
    return console.log(JSON.stringify({ mcpServers: { openken } }, null, 2))
  }
  if (name === 'mcp') return (await import('./mcp.mjs')).serve(client, commands)
  if (name === 'update') {
    const how = {
      npm: `Installed with npm. To update: npm install --global ${metadata.name}@latest`,
      homebrew: 'Installed with Homebrew. To update: brew upgrade openken',
      checkout: 'Running from a checkout. To update: git pull',
    }[installed(script)]
    if (how) return console.log(how)
    const result = await update({ version })
    return console.log(
      result.updated
        ? 'Updated openken ' + version + ' to ' + result.version + '.'
        : 'openken ' + version + ' is the newest version.',
    )
  }
  if (!Object.hasOwn(available, name)) throw Error('Unknown command. See openken --help.')
  const op = available[name]
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
  const usage = ['openken', name, ...op.args.map((k) => typed(k, op.schema.shape[k]))]
  for (const [field, schema] of Object.entries(op.schema.shape)) {
    if (op.args.includes(field)) continue
    const type = schema.isOptional() ? schema.unwrap() : schema
    const many = type.type === 'array',
      name = several[field] ?? field
    const switched = type.type === 'boolean'
    options[name] = { type: switched ? 'boolean' : 'string', multiple: many }
    const flag = '--' + name + (switched ? '' : ' ' + typed(name, type))
    usage.push(schema.isOptional() ? '[' + flag + ']' : flag)
  }
  // parseArgs otherwise treats a negative positional vote as a flag.
  if (name === 'vote' && argv.includes('-1') && !argv.includes('--')) {
    const positionals = argv.filter((v) => v !== '--json')
    if (positionals.length !== 2 || positionals[1] !== '-1') throw Error(usage.join(' '))
    argv = [...argv.filter((v) => v === '--json'), '--', ...positionals]
  }
  const { values, positionals } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    allowNegative: true,
  })
  const { json, help, ...raw } = values
  if (help) return console.log(op.description + '\n' + usage.join(' ') + ' [--json]')
  if (positionals.length !== op.args.length) throw Error(usage.join(' '))
  for (const [field, one] of Object.entries(several))
    if (op.schema.shape[field] && raw[one]) {
      raw[field] = raw[one]
      delete raw[one]
    }
  op.args.forEach((key, i) => {
    raw[key] = positionals[i]
  })
  for (const [key, v] of Object.entries(raw)) {
    const s = op.schema.shape[key]
    if ((s.isOptional() ? s.unwrap() : s).type === 'number')
      raw[key] = /^-?\d+$/.test(v) ? Number(v) : NaN
  }
  const data = await op.run(op.schema.parse(raw))
  console.log(
    json ? JSON.stringify(data) : print(data, name).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''),
  )
}
main(process.argv.slice(2)).catch((e) => {
  const message =
    e instanceof z.ZodError
      ? e.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')
      : e.message
  console.error('openken: ' + message.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
  process.exitCode = 1
})
