#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import { z } from 'zod'
import { connect, verify } from './archive.mjs'
import { operations, upload } from './operations.mjs'
import { installed, launch, update } from './install.mjs'
import metadata from './package.json' with { type: 'json' }

const script = fileURLToPath(import.meta.url)
const { version } = metadata

function decision(item) {
  if (!item.result) return ''
  return (item.result < 0 ? 'Overturned: ' : 'Supported: ') + item.reason
}

// A list, and the options that continue it when there is more.
function list(lines, none, next) {
  const flags = Object.entries(next ?? {}).map(([k, v]) => ' --' + k + ' ' + v)
  return (lines.join('\n') || none) + (flags.length ? '\n\nContinue with' + flags.join('') : '')
}

function print(data) {
  if (data.papers)
    return list(
      data.papers.map((p) => [p.edition, p.title, p.byline, decision(p)].filter(Boolean).join('  ')),
      'No papers.',
      data.next && { before: data.next },
    )
  if (data.manifest)
    return [
      data.manifest.title,
      data.manifest.byline,
      ...(data.result ? [decision(data)] : []),
      data.url,
      data.digest,
      '',
      data.entry,
      ...(data.next === null ? [] : ['', 'Continue with --start ' + data.next]),
    ].join('\n')
  if (data.matches)
    return [
      data.digest,
      ...(!data.matches.length ? ['No exact matches.'] : []),
      ...data.matches.map(
        (m) =>
          'Line ' + m.line + ', column ' + m.column + '  [' + m.start + ', ' + m.end + ')  ' + m.url,
      ),
      ...(data.more ? ['More matches: narrow the excerpt.'] : []),
    ].join('\n')
  if (data.items)
    return list(
      data.items.map((p) =>
        [p.id, 'v' + p.rev, p.title, '@' + p.handle, decision(p)].filter(Boolean).join('  '),
      ),
      'No entries.',
      data.next,
    )
  if (data.tags && !data.id)
    return data.tags.map((t) => t.name + (t.approved ? '' : ' (nominated)')).join('\n')
  return JSON.stringify(data, null, 2)
}

async function files(paths) {
  let size = 0
  const result = []
  for (const path of paths) {
    const info = await stat(path)
    size += info.size
    if (!info.isFile() || size > 48 * 1024 * 1024)
      throw Error('Choose regular files totalling at most 48 MiB.')
    result.push(new File([await readFile(path)], basename(path)))
  }
  return result
}

async function main([name, ...argv]) {
  if (['version', '-v', '--version'].includes(name)) return console.log('openken ' + version)
  const client = connect()
  const commands = operations(client)
  const ref = commands.read.schema.shape.edition
  const local = {
    download: {
      description: 'Save a verified edition ZIP without replacing an existing file.',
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
      description: 'Upload a private draft and optional attachments. Repeat --file for each attachment.',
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
  const available = { ...commands, ...local }
  if (!name || ['help', '-h', '--help'].includes(name)) {
    console.log('OpenKen   ' + client.origin + '\n\nUsage: openken <command> [arguments] [--json]\n')
    for (const [n, op] of Object.entries(available)) console.log(n.padEnd(12) + op.description)
    console.log(
      'config      Print read-only MCP configuration.\nmcp         Start a read-only stdio server. Use --write for token scopes.\nupdate      Install the newest version.\n\nopenken <command> --help   /   OPENKEN_URL   OPENKEN_TOKEN',
    )
    return
  }
  if (name === 'config') {
    const { values } = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, help: { type: 'boolean' } },
    })
    if (values.help) return console.log('openken config   /   read-only MCP configuration')
    const openken = { ...launch(installed(script), script), env: { OPENKEN_URL: client.origin } }
    return console.log(JSON.stringify({ mcpServers: { openken } }, null, 2))
  }
  if (name === 'mcp') {
    const { values } = parseArgs({
      args: argv,
      options: { write: { type: 'boolean' }, help: { type: 'boolean' } },
    })
    if (values.help) return console.log('openken mcp [--write]    stdio, read-only by default')
    return (await import('./mcp.mjs')).serve(client, commands, values.write)
  }
  if (name === 'update') {
    const { values } = parseArgs({ args: argv, options: { help: { type: 'boolean' } } })
    if (values.help) return console.log('openken update   /   install the newest version')
    const how = {
      npm: 'Installed with npm. To update: npm install --global openken@latest',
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
  const usage = ['openken', name, ...op.args.map((k) => '<' + k + '>')]
  for (const [field, schema] of Object.entries(op.schema.shape)) {
    if (op.args.includes(field)) continue
    const type = schema.isOptional() ? schema.unwrap() : schema
    options[field] = { type: 'string', multiple: type.type === 'array' }
    const flag =
      '--' + field + ' <' + (type.options?.join('|') || (field === 'tags' ? 'tag' : field)) + '>'
    usage.push(schema.isOptional() ? '[' + flag + ']' : flag)
  }
  // parseArgs otherwise treats a negative positional vote as a flag.
  if (name === 'vote' && argv.includes('-1') && !argv.includes('--')) {
    const positionals = argv.filter((v) => v !== '--json')
    if (positionals.length !== 3 || positionals[2] !== '-1') throw Error(usage.join(' '))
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
  op.args.forEach((key, i) => {
    raw[key] = positionals[i]
  })
  for (const [key, v] of Object.entries(raw)) {
    const s = op.schema.shape[key]
    if ((s.isOptional() ? s.unwrap() : s).type === 'number')
      raw[key] = /^-?\d+$/.test(v) ? Number(v) : NaN
  }
  const data = await op.run(op.schema.parse(raw))
  console.log(json ? JSON.stringify(data) : print(data).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''))
}
main(process.argv.slice(2)).catch((e) => {
  const message =
    e instanceof z.ZodError
      ? e.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')
      : e.message
  console.error('openken: ' + message.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
  process.exitCode = 1
})
