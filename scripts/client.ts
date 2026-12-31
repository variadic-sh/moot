// Builds what the moot command ships as, under client/dist:
//   node scripts/client.ts              npm/, the package: one file with nothing to install beside it
//   node scripts/client.ts all          and release/, a program with Node inside for every platform,
//   node scripts/client.ts linux-x64    or for the platforms named, with its checksums and formula
// The programs come from `nub compile`. A Mac can build them all, and only a Mac the Mac ones.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { introduction } from '../client/skill.mjs'

const exec = promisify(execFile)
const node = '24.24.0'
const platforms = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-arm64-musl',
  'linux-x64',
  'linux-x64-musl',
  'win32-arm64',
  'win32-x64',
]
const description = 'Read, cite, and discuss Moot research papers from a terminal or AI agent'
const repository = 'variadic-sh/moot'
const { name: packaged, version, engines } = JSON.parse(await readFile('client/package.json', 'utf8'))
const chosen = process.argv[2] === 'all' ? platforms : process.argv.slice(2)
for (const p of chosen) if (!platforms.includes(p)) throw Error('Unknown platform ' + p)

const out = 'client/dist'
await rm(out, { recursive: true, force: true })
const { metafile } = await build({
  entryPoints: ['client/moot.mjs'],
  outfile: out + '/npm/moot.mjs',
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'node22',
  platform: 'node',
  define: { MOOT_INTRO: JSON.stringify(introduction()) },
  legalComments: 'none',
  metafile: true,
})

// The licenses of everything the bundle carries.
const roots = new Set(
  Object.keys(metafile.inputs).flatMap((f) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(f)?.[0] ?? []),
)
const notices = []
for (const root of [...roots].sort()) {
  const pkg = JSON.parse(await readFile(root + '/package.json', 'utf8'))
  const file = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license'].find((f) =>
    existsSync(root + '/' + f),
  )
  if (!file) throw Error('No license file in ' + root)
  notices.push(
    pkg.name + ' ' + pkg.version + '\n\n' + (await readFile(root + '/' + file, 'utf8')).trim(),
  )
}
const rule = '\n\n' + '-'.repeat(80) + '\n\n'
await writeFile(out + '/npm/LICENSES.txt', notices.join(rule) + '\n')
await cp('client/README.md', out + '/npm/README.md')
await writeFile(
  out + '/npm/package.json',
  JSON.stringify(
    {
      name: packaged,
      version,
      description,
      homepage: 'https://moot.phd',
      license: 'MIT',
      type: 'module',
      bin: { moot: 'moot.mjs' },
      files: ['moot.mjs', 'LICENSES.txt'],
      engines,
      repository: {
        type: 'git',
        url: 'git+https://github.com/variadic-sh/moot.git',
        directory: 'client',
      },
    },
    null,
    2,
  ) + '\n',
)
if (!chosen.length) process.exit()

const release = out + '/release'
await mkdir(release)
const res = await fetch('https://raw.githubusercontent.com/nodejs/node/v' + node + '/LICENSE')
if (!res.ok) throw Error('No license for Node ' + node)
const licenses = ['Node.js ' + node + '\n\n' + (await res.text()).trim(), ...notices].join(rule) + '\n'
const sums: Record<string, string> = {}
const pack = async (platform: string) => {
  const windows = platform.startsWith('win32')
  const dir = out + '/programs/' + platform
  const name = windows ? 'moot.exe' : 'moot'
  await mkdir(dir, { recursive: true })
  const details = {
    ProductName: 'Moot',
    FileDescription: 'Moot',
    FileVersion: version,
    ProductVersion: version,
  }
  await exec('nub', [
    ...['compile', out + '/npm/moot.mjs', '--out', dir + '/' + name, '--platform', platform],
    ...['--target', node, '--icu=en', '--no-minify', '--define', 'MOOT_PROGRAM=true'],
    ...(windows ? Object.entries(details).flatMap(([k, v]) => ['--metadata', k + '=' + v]) : []),
  ])
  await writeFile(dir + '/LICENSES.txt', licenses)
  const asset = 'moot-' + platform + '.tar.gz'
  // Without the variable, tar on a Mac adds a file of its own beside each one.
  const env = { ...process.env, COPYFILE_DISABLE: '1' }
  await exec(
    'tar',
    ['--format', 'ustar', '-czf', release + '/' + asset, '-C', dir, name, 'LICENSES.txt'],
    { env },
  )
  sums[platform] = createHash('sha256')
    .update(await readFile(release + '/' + asset))
    .digest('hex')
}
await Promise.all(chosen.map(pack))
await writeFile(release + '/VERSION', version + '\n')
await writeFile(
  release + '/SHA256SUMS',
  chosen.map((p) => sums[p] + '  moot-' + p + '.tar.gz\n').join(''),
)
if (chosen.length !== platforms.length) process.exit()

const source = (cpu: string, platform: string) => `    on_${cpu} do
      url "https://github.com/${repository}/releases/download/v${version}/moot-${platform}.tar.gz"
      sha256 "${sums[platform]}"
    end`
await writeFile(
  release + '/moot.rb',
  `class Moot < Formula
  desc "${description}"
  homepage "https://moot.phd"
  license "MIT"

  on_macos do
${source('arm', 'darwin-arm64')}
${source('intel', 'darwin-x64')}
  end

  on_linux do
${source('arm', 'linux-arm64')}
${source('intel', 'linux-x64')}
  end

  def install
    bin.install "moot"
    prefix.install "LICENSES.txt"
  end

  test do
    assert_match "moot #{version}", shell_output("#{bin}/moot --version")
    assert_match "#{HOMEBREW_PREFIX}/bin/moot", shell_output("#{bin}/moot config")
  end
end
`,
)
