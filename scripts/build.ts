import { build } from 'esbuild'
import reylo from 'reylo/esbuild'
import { cp, rm } from 'node:fs/promises'

await rm('dist', { recursive: true, force: true })
await build({
  entryPoints: ['src/app.ts', 'src/server.ts'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: 'node24',
  platform: 'node',
  packages: 'external',
  plugins: [reylo()],
})
for (const name of ['templates', 'static', 'skills', 'copy.json'])
  await cp(name, 'dist/' + name, { recursive: true })
