import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

const limit = 48 * 1024 * 1024
const most = 101
const isZip = (path) => /\.zip$/i.test(path)

// What someone named to upload: files, folders, and zips, in any order. Each file goes by where it is under the folder that
// holds them all, so that a figure is where the paper says it is. Hidden files stay behind, because a paper is there for good,
// and so do links, because they can lead anywhere.
export async function gather(paths) {
  const found = new Map(),
    left = [],
    tops = []
  let size = 0,
    whole = paths.length === 1 && isZip(paths[0])
  const take = (path, info) => {
    if (!info.isFile()) throw Error(path + ' is not a file or a folder.')
    if (found.has(path)) return
    if (!info.size) return left.push(path)
    size += info.size
    if (size > limit) throw Error('Those files come to more than 48 MB.')
    found.set(path, info)
    if (found.size > most)
      throw Error('A paper takes at most 100 files with it. Put the rest in a zip among them.')
  }
  const walk = async (folder) => {
    for (const entry of (await readdir(folder)).sort()) {
      const path = join(folder, entry),
        info = await lstat(path)
      if (entry.startsWith('.') || info.isSymbolicLink()) left.push(path)
      else if (info.isDirectory()) await walk(path)
      else if (info.isFile()) take(path, info)
      else left.push(path)
    }
  }
  for (const named of paths) {
    const path = resolve(named),
      info = await stat(path).catch(() => {
        throw Error('There is no file or folder called ' + named + '.')
      })
    if (info.isDirectory()) {
      whole = true
      tops.push(path)
      await walk(path)
    } else {
      tops.push(dirname(path))
      take(path, info)
    }
  }
  if (!found.size) throw Error('There is nothing in there to upload.')
  const root = tops.reduce((a, b) => {
    const [x, y] = [a.split(sep), b.split(sep)]
    const end = x.findIndex((part, i) => part !== y[i])
    return end < 0 ? a : x.slice(0, end).join(sep) || sep
  })
  const name = (path) => relative(root, path).split(sep).join('/')
  const files = []
  for (const path of found.keys())
    files.push({ name: name(path), file: new File([await readFile(path)], basename(path)) })
  return { files, whole, left: left.map(name) }
}
