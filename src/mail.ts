import { edge } from './blobs.ts'
import { hash } from './db.ts'
import { escape } from './tex.ts'

export const local = () =>
  /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/.test(process.env.BETTER_AUTH_URL ?? '')
export const mailing = () => edge('POST', '/mail') !== null
type Message = {
  to: string
  subject: string
  about: string
  link?: string
  label?: string
  code?: string
  // What someone who did not ask for the message should do.
  ignore?: string
}
// A copy of the site on your own machine sends nothing. It keeps the last message to an address, for its own pages.
const unsent = new Map<string, Message>()
export const undelivered = (to: string) => (mailing() || !local() ? undefined : unsent.get(to))
// What every email looks like. A mail app has none of the site's fonts or styles.
export const sheet = (body: string) =>
  `<div style="font:16px/1.5 system-ui,-apple-system,Segoe UI,Arial,sans-serif;color:#111;max-width:560px">${body}</div>`
export const button = (label: string, link: string) =>
  `<p style="margin:24px 0"><a href="${escape(link)}" style="display:inline-block;background:#111;color:#fff;` +
  `padding:10px 18px;border-radius:6px;text-decoration:none">${escape(label)}</a></p>`
export async function mail(message: Message) {
  const { to, subject, about, link, label, code } = message
  const ignore = message.ignore ?? "If this wasn't you, ignore this email."
  // Beside a link, the code is only for someone who reads the message on another device.
  const other = link && code && 'Reading this on another device? Enter this code there: '
  const text =
    [about, link, code && (other || 'Code: ') + code, ignore].filter(Boolean).join('\n\n') + '\n'
  const html = sheet(
    `<p>${escape(about)}</p>` +
      (link ? button(label ?? link, link) : '') +
      (other ? `<p>${other}<b>${code}</b></p>` : '') +
      (code && !other
        ? `<p style="font:600 28px/1.3 ui-monospace,Menlo,Consolas,monospace;letter-spacing:4px">${code}</p>`
        : '') +
      (ignore ? `<p style="color:#666;font-size:14px">${escape(ignore)}</p>` : ''),
  )
  if (mailing()) await post({ from: 'sign-in', to, subject, text, html })
  else if (local()) unsent.set(to, message)
  else throw Error('Mail is not set up.')
}
// The edge Worker sends it, from one of two addresses.
export async function post(message: {
  from: 'sign-in' | 'notifications'
  to: string
  subject: string
  text: string
  html: string
  headers?: Record<string, string>
}) {
  const body = JSON.stringify(message)
  const res = await fetch(edge('POST', '/mail', { sha256: hash(body) })!, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw Error('Mail failed (' + res.status + ')')
}
