import { edge } from './blobs.ts'
import { hash } from './db.ts'
import { escape } from './tex.ts'

export const local = () =>
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/.test(process.env.BETTER_AUTH_URL ?? '')
export const mailing = () => edge('POST', '/mail') !== null
// One message with one thing to click. A copy of the site on your own machine prints it instead.
export async function mail(to: string, subject: string, about: string, label: string, link: string) {
  const text = `${about}\n\n${link}\n\nIf this wasn't you, ignore this email.\n`
  const html =
    '<div style="font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif;color:#111;max-width:480px">' +
    `<p>${escape(about)}</p><p><a href="${escape(link)}" style="display:inline-block;background:#111;color:#fff;` +
    `padding:10px 18px;text-decoration:none">${escape(label)}</a></p>` +
    `<p style="color:#666;font-size:14px">If this wasn't you, ignore this email.</p></div>`
  const body = JSON.stringify({ to, subject, text, html }),
    at = edge('POST', '/mail', { sha256: hash(body) })
  if (at) {
    const res = await fetch(at, { method: 'POST', body, signal: AbortSignal.timeout(20000) })
    if (!res.ok) throw Error('Mail failed (' + res.status + ')')
  } else if (local()) console.log(`Mail to ${to}: ${subject}\n${link}`)
  else throw Error('Mail is not set up.')
}
