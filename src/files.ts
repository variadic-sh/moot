import type { Pool } from 'pg'
import { check } from './db.ts'
import { edge } from './blobs.ts'
import { imageType, read, type FileInfo } from './paper.ts'
import type { Ctx } from './views.ts'

// Readers get a file straight from where it is kept, when that place can hand it out.
export async function hand(c: Ctx, db: Pool, file: FileInfo, type?: string) {
  check(file, 'File not found.', 404)
  const name = file.name.split('/').at(-1)!
  const near = edge('GET', '/blobs/' + file.sha256, type ? { type } : { name })
  if (near) return c.redirect(near)
  const data = await read(db, file)
  if (!type) return download(c, name, data)
  c.header('Content-Type', type)
  // Shown in a page, never as one: an SVG opened by itself could otherwise act for the site.
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  )
  return c.body(Uint8Array.from(data))
}
export function show(c: Ctx, db: Pool, file: FileInfo) {
  const type = file && imageType(file)
  check(type, 'File not found.', 404)
  return hand(c, db, file, type)
}
export function download(c: Ctx, name: string, data: Uint8Array, type = 'application/octet-stream') {
  c.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name))
  c.header('Content-Type', type)
  return c.body(Uint8Array.from(data))
}
