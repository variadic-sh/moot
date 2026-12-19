import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { unzipSync } from 'fflate'
import assert from 'node:assert/strict'
const [path, expected] = process.argv.slice(2)
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const files = unzipSync(readFileSync(path))
assert.equal(hash(files['manifest.json']), expected, 'Unexpected edition digest')
const manifest = JSON.parse(Buffer.from(files['manifest.json']).toString())
assert.equal(manifest.files.length + 1, Object.keys(files).length)
for (const file of manifest.files) {
  assert.equal(files[file.name].length, file.bytes)
  assert.equal(hash(files[file.name]), file.sha256, 'File differs: ' + file.name)
}
console.log(manifest.paper, 'v' + manifest.version, manifest.files.length, 'files verified')
