import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createApp } from '../../src/app.ts'
import { database, nonce, required } from '../../src/db.ts'
import { migrate } from '../../scripts/migrate.ts'
import { review } from '../../src/entries.ts'
import { keep } from '../../src/records.ts'
import { connect, verify } from '../archive.mjs'
import { gather } from '../files.mjs'
import { introduction } from '../skill.mjs'
import { unzipSync, zipSync } from 'fflate'

const bin = fileURLToPath(new URL('../moot.mjs', import.meta.url))
const exec = promisify(execFile)

test('origins are explicit for account operations, never tool arguments', async () => {
  assert.throws(() => connect({ MOOT_URL: 'http://example.com' }))
  assert.throws(() => connect({ MOOT_URL: 'https://example.com/api' }))
  await assert.rejects(
    connect({ MOOT_CONFIG_DIR: tmpdir() + '/moot-none' }).request('/api/me', {
      privateRead: true,
    }),
    /Run moot login first/,
  )
})

test('the skill has a name, a description, and a short introduction for MCP', async () => {
  const [, front, intro] = (
    await readFile(new URL('../../skills/moot/SKILL.md', import.meta.url), 'utf8')
  ).split(/^---$/m)
  assert.match(front, /^\nname: moot\ndescription: .{50,1000}\n$/)
  assert(intro.trim() && intro.trim().length < 1700)
})

test('files, folders, and zips go up as they are on disk, without what should stay private', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'moot-files-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const at = (...parts) => join(dir, ...parts)
  await mkdir(at('lattice', 'data'), { recursive: true })
  await mkdir(at('lattice', '.git'))
  await mkdir(at('other'))
  for (const [path, text] of Object.entries({
    'lattice/paper.md': '# A',
    'lattice/data/a.csv': 'x',
    'lattice/empty.csv': '',
    'lattice/.env': 'SECRET=1',
    'lattice/.git/config': 'x',
    'other/b.csv': 'x',
    'c.zip': 'x',
  }))
    await writeFile(at(...path.split('/')), text)
  await symlink(at('other', 'b.csv'), at('lattice', 'link.csv'))
  const names = async (...paths) => {
    const { files, whole, left } = await gather(paths.map((path) => at(path)))
    return [files.map((f) => f.name), whole, left]
  }
  const left = ['.env', '.git', 'empty.csv', 'link.csv']
  assert.deepEqual(await names('lattice'), [['data/a.csv', 'paper.md'], true, left])
  assert.deepEqual(await names('lattice/data/a.csv', 'lattice/paper.md'), [
    ['data/a.csv', 'paper.md'],
    false,
    [],
  ])
  assert.deepEqual((await names('lattice', 'lattice/paper.md', 'other/b.csv'))[0], [
    'lattice/data/a.csv',
    'lattice/paper.md',
    'other/b.csv',
  ])
  assert.deepEqual(await names('c.zip'), [['c.zip'], true, []])
  await assert.rejects(names('lattice/none.md'), /no file or folder called/)
  await assert.rejects(names('lattice/.git/..', 'lattice/empty.csv', 'x'), /no file or folder/)
  await writeFile(at('big'), Buffer.alloc(49 * 1024 * 1024))
  await assert.rejects(names('big'), /48 MB/)
})

test('terminal and MCP clients use the same papers, permissions, passages, and comments', async (t) => {
  const connection = process.env.TEST_DATABASE_URL
  assert(connection && connection !== process.env.DATABASE_URL)
  const pool = database(connection)
  t.after(() => pool.end())
  await migrate(pool)
  const app = createApp(pool)
  const http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
  t.after(
    () =>
      new Promise((resolve) => {
        http.close(resolve)
        http.closeAllConnections()
      }),
  )
  await once(http, 'listening')
  const origin = 'http://127.0.0.1:' + http.address().port
  const dir = await mkdtemp(join(tmpdir(), 'moot-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ask = (path, body, headers = {}) => {
    const form = new FormData()
    for (const [k, v] of Object.entries(body ?? {})) for (const x of [v].flat()) form.append(k, x)
    const base = process.env.BETTER_AUTH_URL
    return app.request(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin: base, ...headers },
      body: body && form,
    })
  }
  async function account(...permissions) {
    const handle = 'user' + nonce(6)
    const email = handle + '@example.com'
    const [, code] = /code <code>(\d{6})</.exec(await (await ask('/signup', { email })).text())
    const joined = await ask('/code', { email, code })
    assert.equal(joined.status, 303)
    const cookie = joined.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    const page = (path, body) => ask(path, body, { cookie })
    await page('/handle', { handle })
    await page('/settings', { name: 'A. Example' })
    const issue = async (...permissions) => {
      const made = await page('/tokens', { name: 'Lab', permissions, days: '30' })
      return /moot_[0-9A-Za-z]{42}/.exec(await made.text())[0]
    }
    const member = await required(pool, 'SELECT * FROM members WHERE handle=$1', handle)
    return { member, page, issue, token: await issue(...permissions) }
  }
  const author = await account('draft', 'publish')
  const reader = await account('comment', 'vote')
  const env = (token) => ({
    MOOT_URL: origin,
    MOOT_CONFIG_DIR: join(dir, 'none'),
    ...(token ? { MOOT_TOKEN: token } : {}),
  })
  async function cli(token, ...args) {
    const { stdout } = await exec(process.execPath, [bin, ...args, '--json'], { env: env(token) }).catch(
      (e) => {
        // What went wrong is JSON too.
        throw Object.assign(Error(), { code: e.code }, JSON.parse(e.stderr), {
          message: JSON.parse(e.stderr).error,
        })
      },
    )
    return JSON.parse(stdout)
  }
  async function start(token, vars = env(token)) {
    const client = new Client({ name: 'moot-test', version: '1.0.0' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, 'mcp'],
        env: vars,
      }),
    )
    t.after(() => client.close())
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name.slice('moot_'.length))
    const run = (name, args) => client.callTool({ name: 'moot_' + name, arguments: args })
    const call = async (name, args) => {
      const res = await run(name, args)
      if (res.isError) assert.fail(res.content[0].text)
      return res.structuredContent
    }
    return { names, run, call, about: client.getInstructions() }
  }
  const { mcpServers } = await cli(author.token, 'config')
  assert.deepEqual(mcpServers.moot, {
    command: 'node',
    args: [bin, 'mcp'],
    env: { MOOT_URL: origin },
  })
  const guest = await start()
  const writer = await start(author.token)
  const talker = await start(reader.token)
  assert(guest.about.startsWith(introduction()))
  assert(guest.about.includes(origin + '/skill.md'))
  assert(guest.about.length < 2048)
  assert(writer.about.length < 1700)
  const added = ({ names }) => names.filter((n) => !guest.names.includes(n))
  assert.deepEqual(added(writer), ['inbox', 'draft', 'drafts', 'publish'])
  assert.deepEqual(added(talker), [
    'inbox',
    'comment',
    'edit',
    'upvote',
    'downvote',
    'unvote',
    'vouch',
    'unvouch',
    'follow',
    'unfollow',
  ])

  const manuscript = join(dir, 'paper.md'),
    data = join(dir, 'data.csv')
  const title = 'Example ' + nonce(5)
  await writeFile(manuscript, '# ' + title + '\n\nA 🪐 marker. Another marker.')
  await writeFile(data, 'x,y\n1,2')
  const args = ['draft', data, manuscript, '--board', 'Number theory', '--board', 'physics']
  await assert.rejects(cli(reader.token, ...args), /does not have the "draft" permission/)
  const { draft, digest } = await cli(author.token, ...args)
  assert.equal((await cli(null, 'search', title)).papers.length, 0)
  // Without someone to ask, it shows the draft and how to publish exactly that.
  await assert.rejects(
    exec(process.execPath, [bin, 'publish', draft], { env: env(author.token) }),
    (e) => {
      assert.match(e.stdout, RegExp(title + '\\nA. Example\\n[^]*Number theory, Physics\\n[^]*data.csv'))
      assert(e.stderr.includes('moot publish ' + draft + ' --digest ' + digest))
      return e.code === 1
    },
  )
  const { url } = await cli(author.token, 'publish', draft, '--digest', digest)
  const [found] = (await guest.call('search', { query: title, board: 'number-theory' })).papers
  assert.deepEqual([found.url, found.digest, found.boards], [url, digest, ['Number theory', 'Physics']])
  const { edition } = found,
    paper = edition.split('/')[0]

  const read = await cli(null, 'read', edition)
  assert(read.files.some((f) => f.name === 'files/data.csv'))
  const slice = await guest.call('read', { paper: edition, start: 1, length: 5 })
  assert.equal(slice.text, Array.from(read.text).slice(1, 6).join(''))
  assert.equal(slice.next, 6)

  const { matches } = await guest.call('locate', { paper, exact: 'marker' })
  assert.equal(matches.length, 2)
  const said = { paper: edition, exact: 'marker', body: 'Check the second one.' }
  assert.match((await talker.run('comment', said)).content[0].text, /more than once/)
  assert.match(
    (await talker.run('comment', { ...said, exact: 'absent' })).content[0].text,
    /not in [\da-f]+\/v1/,
  )
  const { start: at } = matches[1]
  const first = await talker.call('comment', { ...said, start: at, key: 'once' })
  assert.equal((await talker.call('comment', { ...said, start: at, key: 'once' })).id, first.id)
  const answer = await cli(
    reader.token,
    'comment',
    paper,
    '--file',
    data,
    '--body',
    'Done.',
    '--parent',
    String(first.id),
  )
  const { comments } = await guest.call('comments', { paper })
  assert.deepEqual(
    comments.map((n) => [n.id, n.parent, n.passage?.start, n.passage?.checked, n.evidence]),
    [
      [first.id, null, at, true, null],
      [answer.id, first.id, undefined, undefined, 'data.csv'],
    ],
  )

  await talker.call('edit', { comment: answer.id, revision: 1, body: 'Done, twice.' })
  assert.match(
    (await talker.run('edit', { comment: answer.id, revision: 1, body: 'Late' })).content[0].text,
    /changed/,
  )
  // A person means the words that are there now.
  const { revision } = await cli(reader.token, 'edit', String(answer.id), '--body', 'Done, thrice.')
  assert.equal(revision, 3)
  assert.equal((await guest.call('person', { handle: '@' + reader.member.handle })).comments, 2)

  // The next edition: started by name, changed in steps, and read back.
  const next = { revises: paper, source: '# ' + title + '\n\nOne 🪐 marker.', change: 'Shorter.' }
  const started = await writer.call('draft', { ...next, references: ['10.1000/xyz123 A source'] })
  const { draft: did } = started
  assert.match((await writer.run('draft', { draft: did, summary: 'Short.' })).content[0].text, /digest/)
  const ready = await writer.call('draft', { draft: did, digest: started.digest, summary: 'Short.' })
  const seen = await writer.call('drafts', { draft: did })
  assert.deepEqual(
    [seen.version, seen.summary, seen.change, seen.references[0].target, seen.digest],
    [2, 'Short.', 'Shorter.', 'https://doi.org/10.1000/xyz123', ready.digest],
  )
  const listed = await exec(process.execPath, [bin, 'drafts'], { env: env(author.token) })
  assert(listed.stdout.includes(did + '  ' + title + '  edition 2'))
  assert.equal((await cli(null, 'papers', '--author', author.member.handle)).papers.length, 1)
  await assert.rejects(
    cli(author.token, 'draft', manuscript, '--revises', url, '--change', 'Again'),
    (e) => e.status === 409 && e.code === 1 && e.message.includes(did),
  )
  assert.equal((await cli(author.token, 'draft', '--draft', did, '--title', 'New')).title, 'New')

  const { inbox } = await writer.call('inbox', {})
  assert(inbox.length && inbox.every((n) => n.handle !== author.member.handle))
  assert.match(
    (await exec(process.execPath, [bin, 'inbox'], { env: env(author.token) })).stdout,
    /commented|answered you/,
  )
  // Signing in saves a token of its own, which an agent started here uses too.
  const home = { PATH: process.env.PATH, MOOT_URL: origin, MOOT_CONFIG_DIR: join(dir, 'config') }
  const signing = promisify(execFile)(process.execPath, [bin, 'login'], { env: home })
  const { code } = await new Promise((done) =>
    signing.child.stderr.on('data', (text) => {
      const [, code] = /Your code is (\S+)/.exec(text) ?? []
      if (code) done({ code })
    }),
  )
  await author.page('/login', {
    code,
    name: 'Laptop',
    permissions: ['comment'],
    days: '30',
    answer: 'allow',
  })
  assert.match(
    (await signing).stdout,
    new RegExp('Signed in as @' + author.member.handle + '. Allowed: comment.'),
  )
  const kept = join(home.MOOT_CONFIG_DIR, 'credentials.json')
  if (process.platform !== 'win32') assert.equal((await stat(kept)).mode & 0o777, 0o600)
  const mine = await start(null, home)
  assert.deepEqual(added(mine), ['inbox', 'comment', 'edit'])
  const run = async (...args) => (await exec(process.execPath, [bin, ...args], { env: home })).stdout
  await assert.rejects(
    run('upvote', paper),
    /"vote" permission. Run moot login again.*http\S+\/settings#tokens/,
  )
  assert.match(await run('me'), /^@.+\nToken {4}Laptop\nCan {6}comment\nExpires {2}20\d\d-/)
  // An agent whose sign-in was revoked still starts, reads, and says what to do about it.
  await pool.query(`UPDATE tokens SET revoked=now() WHERE name='Laptop'`)
  const cut = await start(null, home)
  assert.deepEqual(added(cut), [])
  assert.match(cut.about, /you can only read[^]*was revoked[^]*moot login/)
  await assert.rejects(run('me'), /was revoked. Run moot login again/)
  assert.match(await run('logout'), /Signed out @/)
  await assert.rejects(stat(kept), /ENOENT/)
  await assert.rejects(run('me'), /Run moot login first/)
  assert.equal((await mine.run('comment', { paper, body: 'After signing out' })).isError, true)

  const zip = join(dir, 'edition.zip')
  await cli(null, 'download', edition, zip, '--digest', digest)
  await assert.rejects(cli(null, 'download', edition, zip), /is there already/)
  assert.equal((await guest.call('verify', { paper, digest })).files, read.files.length)
  assert.equal((await cli(null, 'verify', url)).digest, digest)
  const bytes = unzipSync(await readFile(zip))
  bytes['files/data.csv'][0] ^= 1
  assert.throws(() => verify(zipSync(bytes), digest, edition), /verification failed/)

  await assert.rejects(cli(reader.token, 'downvote', paper), /only be voted up/)
  assert.equal((await cli(await author.issue('vote'), 'downvote', String(first.id))).vote, 'down')
  const { points, vote } = await talker.call('upvote', { target: paper })
  assert.deepEqual([points, vote], [1, 'up'])
  assert.equal((await talker.run('upvote', { target: String(first.id) })).isError, true)
  assert.equal((await talker.call('vouch', { edition })).backers, 1)
  assert.equal((await talker.call('unvouch', { edition })).vouched, false)
  assert.equal((await cli(reader.token, 'follow', 'physics')).following, true)
  const writing = '@' + author.member.handle
  assert.deepEqual(await talker.call('follow', { target: writing }), {
    following: true,
    followers: 1,
  })
  assert.equal((await guest.call('person', { handle: writing })).followers, 1)
  assert.deepEqual((await guest.call('citations', { paper: edition })).cites, { count: 0, papers: [] })
  assert.deepEqual(await cli(null, 'people', '--period', 'all'), { people: [], next: null })
  const plain = async (...args) =>
    (await exec(process.execPath, [bin, ...args], { env: env(reader.token) })).stdout.trim()
  assert.equal(await plain('upvote', paper), '1 point. You upvoted it.')
  assert.equal(await plain('unvote', paper), '0 points. You have no vote on it.')
  assert.equal(await plain('unfollow', 'physics'), 'You don’t follow it.')
  assert.equal(await plain('people'), 'Nobody yet.')
  assert.equal(await plain('citations', edition), 'Cites 0\n\nCited by 0')
  assert.match(await plain('comment', '--help'), /--kind Comment\|Question\|/)
  assert.equal(await plain('help', 'draft'), await plain('draft', '--help'))
  assert.match(await plain('update', '--help'), /^Install the newest version.\n\nUsage: moot update$/)
  assert.match(await plain('papers', '--following'), new RegExp(title))
  const onward = /^Next: moot (read .*)$/m.exec(await plain('read', edition, '--length', '4'))[1]
  assert.equal(onward, 'read ' + edition + ' --length 4 --start 4')
  assert.match(await plain(...onward.split(' ')), /--start 8$/)
  for (const [args, said] of [
    [['nothing'], /no command called nothing/],
    [['read'], /Usage: moot read PAPER/],
    [['papers', '--board', 'a', '--board', 'b'], /--board once/],
    [['papers', '--query', 'x'], /Unknown option '--query'/],
  ])
    await assert.rejects(plain(...args), (e) => e.code === 2 && said.test(e.stderr))
  assert((await cli(null, 'boards')).boards.some((b) => b.slug === 'physics' && b.papers > 0))
  assert((await guest.call('events', { board: 'physics' })).after > 0)
  assert.deepEqual((await cli(reader.token, 'me')).permissions, ['comment', 'vote'])

  // A paper from elsewhere goes by its arXiv ID, whose last digit can be a zero.
  const known = '2601.' + String(Math.floor(Math.random() * 9999)).padStart(4, '0') + '0',
    link = 'https://arxiv.org/abs/' + known
  await keep(pool, [
    {
      paper: known,
      doi: null,
      title: 'Elsewhere ' + title,
      authors: ['Marie Curie'],
      abstract: 'We count chords.',
      created: '2026-01-15T10:00:00Z',
      venue: null,
      license: null,
      boards: ['Physics'],
    },
  ])
  const away = await cli(null, 'read', known)
  assert.deepEqual([away.edition, away.text, away.source], [known, 'We count chords.', link])
  assert.equal((await guest.call('read', { paper: link + 'v2' })).edition, known)
  const { papers: both } = await guest.call('search', { query: title, board: 'Physics' })
  assert.deepEqual(both.map((p) => p.edition).sort(), [edition, known].sort())
  await cli(reader.token, 'comment', known, '--body', 'All of them?', '--exact', 'count chords')
  const [asked] = (await guest.call('comments', { paper: 'arXiv:' + known })).comments
  assert.deepEqual(
    [asked.body, asked.passage],
    ['All of them?', { exact: 'count chords', checked: false }],
  )
  assert.equal((await cli(reader.token, 'upvote', known)).points, 1)
  assert.match((await guest.run('read', { paper: 'chords' })).content[0].text, /an arXiv ID, a DOI/)

  const moderator = { ...(await account('comment')).member, moderator: true },
    reason = 'The second one is missing.'
  await pool.query('UPDATE members SET moderator=true WHERE id=$1', [moderator.id])
  const { id } = await required(pool, 'SELECT id FROM entries WHERE paper=$1', paper)
  await review(pool, moderator, id, 1, { result: 'overturned', reason })
  for (const args of [
    ['search', title],
    ['read', edition],
  ]) {
    const { stdout } = await exec(process.execPath, [bin, ...args], { env: env() })
    assert(stdout.includes('Overturned: ' + reason))
  }
  assert.equal((await talker.run('vouch', { edition, value: 0 })).isError, true)
  await pool.query('UPDATE tokens SET revoked=now() WHERE account=$1', [reader.member.id])
  assert.equal((await talker.run('comment', { paper, body: 'Late' })).isError, true)
})
