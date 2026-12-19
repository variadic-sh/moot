import { build } from 'esbuild'
import reylo from 'reylo/esbuild'
import { cp } from 'node:fs/promises'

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
for (const name of ['templates', 'static', 'copy.json'])
  await cp(name, 'dist/' + name, { recursive: true })
