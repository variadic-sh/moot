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
export async function mail(message: Message) {
  const { to, subject, about, link, label, code } = message
  const ignore = message.ignore ?? "If this wasn't you, ignore this email."
  // Beside a link, the code is only for someone who reads the message on another device.
  const other = link && code && 'Reading this on another device? Enter this code there: '
  const text =
    [about, link, code && (other || 'Code: ') + code, ignore].filter(Boolean).join('\n\n') + '\n'
  const html =
    '<div style="font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif;color:#111;max-width:480px">' +
    `<p>${escape(about)}</p>` +
    (link
      ? `<p><a href="${escape(link)}" style="display:inline-block;background:#111;color:#fff;` +
        `padding:10px 18px;border-radius:6px;text-decoration:none">${escape(label ?? link)}</a></p>`
      : '') +
    (other ? `<p>${other}<b>${code}</b></p>` : '') +
    (code && !other
      ? `<p style="font:600 28px/1.3 ui-monospace,Menlo,Consolas,monospace;letter-spacing:4px">${code}</p>`
      : '') +
    (ignore ? `<p style="color:#666;font-size:14px">${escape(ignore)}</p>` : '') +
    '</div>'
  const body = JSON.stringify({ to, subject, text, html }),
    at = edge('POST', '/mail', { sha256: hash(body) })
  if (at) {
    const res = await fetch(at, { method: 'POST', body, signal: AbortSignal.timeout(20000) })
    if (!res.ok) throw Error('Mail failed (' + res.status + ')')
  } else if (local()) unsent.set(to, message)
  else throw Error('Mail is not set up.')
}
