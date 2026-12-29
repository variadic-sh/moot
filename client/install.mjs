import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import metadata from './package.json' with { type: 'json' }

const releases = 'https://github.com/variadic-sh/openken/releases'
const cellar = /\/Cellar\/openken\/[^/]+(?=\/bin\/openken$)/

// How this copy was installed decides what an agent's configuration names and how it updates.
// scripts/client.ts sets OPENKEN_PROGRAM in the standalone programs, which run from wherever nub unpacks them.
export function installed(
  script,
  program = process.execPath,
  compiled = typeof OPENKEN_PROGRAM !== 'undefined',
) {
  if (compiled) return cellar.test(program) ? 'homebrew' : 'program'
  return /[\\/]node_modules[\\/]@openken[\\/]cli[\\/][^\\/]+$/.test(script) ? 'npm' : 'checkout'
}

// Every path here outlives an upgrade: never Homebrew's versioned folder, never one Node's own.
export function launch(kind, script, program = process.execPath, platform = process.platform) {
  if (kind === 'program') return { command: program, args: ['mcp'] }
  if (kind === 'homebrew') return { command: program.replace(cellar, ''), args: ['mcp'] }
  if (kind === 'checkout') return { command: 'node', args: [script, 'mcp'] }
  const npx = ['npx', '-y', metadata.name, 'mcp']
  // npx is a batch file on Windows, which only a shell can start.
  const [command, ...args] = platform === 'win32' ? ['cmd', '/c', ...npx] : npx
  return { command, args }
}

export function platform() {
  const { platform, arch, report } = process
  const musl = platform === 'linux' && !report.getReport().header.glibcVersionRuntime
  return platform + '-' + arch + (musl ? '-musl' : '')
}

async function fetched(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(600000) }).catch((e) => {
    throw Error('Cannot reach ' + url + ': ' + (e.cause?.message ?? e.message))
  })
  if (!res.ok) throw Error('Cannot download ' + url + ': HTTP ' + res.status)
  return Buffer.from(await res.arrayBuffer())
}

// The one member of a release's archive with this name.
export function member(tar, name) {
  const field = (at, length) => tar.toString('latin1', at, at + length).replace(/\0.*$/s, '')
  for (let at = 0; at + 512 <= tar.length && tar[at];) {
    const size = parseInt(field(at + 124, 12), 8)
    if (field(at, 100).replace(/^\.\//, '') === name) return tar.subarray(at + 512, at + 512 + size)
    at += 512 + Math.ceil(size / 512) * 512
  }
  throw Error('The release archive holds no ' + name + '.')
}

export async function update({
  version,
  program = process.execPath,
  target = platform(),
  base = process.env.OPENKEN_DOWNLOAD_URL?.replace(/\/$/, ''),
}) {
  const latest = (await fetched((base ?? releases + '/latest/download') + '/VERSION')).toString().trim()
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(latest)) throw Error('Unexpected release version.')
  if (latest === version) return { version, updated: false }
  const from = base ?? releases + '/download/v' + latest
  const asset = 'openken-' + target + '.tar.gz'
  const [sums, archive] = await Promise.all(['SHA256SUMS', asset].map((f) => fetched(from + '/' + f)))
  const line = sums
    .toString()
    .split('\n')
    .find((l) => l.split(/\s+\*?/)[1] === asset)
  if (!line || createHash('sha256').update(archive).digest('hex') !== line.split(/\s/)[0])
    throw Error(asset + ' does not match its checksum. Nothing was changed.')
  const windows = target.startsWith('win32')
  const next = program + (windows ? '.new.exe' : '.new')
  await writeFile(next, member(gunzipSync(archive), windows ? 'openken.exe' : 'openken'), {
    mode: 0o755,
  })
  try {
    const old = windows && (await aside(program))
    await rename(next, program).catch(async (e) => {
      if (old) await rename(old, program)
      throw e
    })
  } finally {
    await rm(next, { force: true })
  }
  return { version: latest, updated: true }
}

// Windows lets a running program be renamed but not replaced or deleted. So the old one steps aside
// under a name of its own, and goes at the first update after the last agent running it has closed.
async function aside(program) {
  const [dir, name] = [dirname(program), basename(program) + '.']
  for (const file of await readdir(dir))
    if (file.startsWith(name) && file.endsWith('.old')) await rm(join(dir, file)).catch(() => {})
  const old = program + '.' + Date.now() + '.old'
  await rename(program, old)
  return old
}
