import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { installed, launch, update } from '../install.mjs'

const bin = fileURLToPath(new URL('../openken.mjs', import.meta.url))

test('an agent is pointed at a command that outlives an upgrade', () => {
  const node = '/opt/homebrew/Cellar/node/26.13.1/bin/node'
  const setup = (script, program, compiled, platform = 'darwin') => {
    const { command, args } = launch(installed(script, program, compiled), script, program, platform)
    return [command, ...args].join(' ')
  }
  const cache = '/Users/me/.npm/_npx/1f/node_modules/@openken/cli/openken.mjs'
  assert.equal(setup(cache, node, false), 'npx -y @openken/cli mcp')
  assert.equal(
    setup('C:\\npm\\node_modules\\@openken\\cli\\openken.mjs', 'C:\\node.exe', false, 'win32'),
    'cmd /c npx -y @openken/cli mcp',
  )
  assert.equal(setup('/src/client/openken.mjs', node, false), 'node /src/client/openken.mjs mcp')
  assert.equal(
    setup('', '/opt/homebrew/Cellar/openken/0.1.0/bin/openken', true),
    '/opt/homebrew/bin/openken mcp',
  )
  assert.equal(setup('', '/Users/me/.local/bin/openken', true), '/Users/me/.local/bin/openken mcp')
})

test('a list that goes on says how to continue it', async (t) => {
  const paper = { paper: 'a', version: 1, title: 'Chords', authors: 'A. Example', boards: ['Geometry'] }
  const said = { id: 3, handle: 'wren', kind: 'Comment', body: 'Why?' }
  const http = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url.includes('/comments')
          ? { comments: [said], next: 9 }
          : { papers: [paper], next: req.url.includes('before=7') ? null : 7 },
      ),
    ),
  ).listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const env = { ...process.env, OPENKEN_URL: 'http://127.0.0.1:' + http.address().port }
  const run = async (...args) =>
    (await promisify(execFile)(process.execPath, [bin, ...args], { env })).stdout
  assert.match(await run('papers'), /Chords[^]*Geometry\n\nContinue with --before 7\n$/)
  assert.doesNotMatch(await run('papers', '--before', '7'), /Continue/)
  assert.match(await run('comments', 'a'.repeat(16)), /^3  @wren\n  Why\?\n\nContinue with --after 9\n$/)
})

function tar(files) {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const head = Buffer.alloc(512)
    head.write(name)
    head.write(text.length.toString(8).padStart(11, '0'), 124)
    return [head, Buffer.concat([Buffer.from(text)], Math.ceil(text.length / 512) * 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

test('a program replaces itself with a checked release, or stays as it was', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'openken-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = { '/VERSION': '0.2.0\n' }
  const http = createServer((req, res) => {
    res.statusCode = files[req.url] ? 200 : 404
    res.end(files[req.url])
  }).listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const base = 'http://127.0.0.1:' + http.address().port
  for (const [target, name] of [
    ['linux-x64', 'openken'],
    ['win32-x64', 'openken.exe'],
  ]) {
    const asset = 'openken-' + target + '.tar.gz'
    const program = join(dir, name)
    const run = (version) => update({ version, program, target, base })
    await writeFile(program, 'old')
    files['/' + asset] = tar({ 'LICENSES.txt': 'text', [name]: 'new' })
    files['/SHA256SUMS'] = '0'.repeat(64) + '  ' + asset + '\n'
    await assert.rejects(run('0.1.0'), /does not match its checksum/)
    assert.equal(await readFile(program, 'utf8'), 'old')
    const sum = createHash('sha256')
      .update(files['/' + asset])
      .digest('hex')
    files['/SHA256SUMS'] = sum + '  ' + asset + '\n'
    assert.deepEqual(await run('0.2.0'), { version: '0.2.0', updated: false })
    assert.deepEqual(await run('0.1.0'), { version: '0.2.0', updated: true })
    assert.equal(await readFile(program, 'utf8'), 'new')
    if (process.platform !== 'win32') assert.equal((await stat(program)).mode & 0o777, 0o755)
  }
  // On Windows the old program is left for the next update to clear, since it may be running.
  const left = () => readdir(dir).then((names) => names.map((n) => n.replace(/\d+/, 'N')).sort())
  assert.deepEqual(await left(), ['openken', 'openken.exe', 'openken.exe.N.old'])
  await update({ version: '0.1.0', program: join(dir, 'openken.exe'), target: 'win32-x64', base })
  assert.deepEqual(await left(), ['openken', 'openken.exe', 'openken.exe.N.old'])
})
