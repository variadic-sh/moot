import { readFileSync } from 'node:fs'
import { verify } from '../client/archive.mjs'

const [path, expected] = process.argv.slice(2)
const result = verify(readFileSync(path), expected)
console.log(result.edition, result.files, 'files verified')
