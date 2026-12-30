import { escape } from './tex.ts'

const tag = (kind: string, text: string) => `<span class="${kind}">${escape(text)}</span>`
// The words in an example that the reader replaces with their own.
const hole = /^(PAPER(\/v1)?|DRAFT|DIGEST|COMMENT|REVISION|BOARD|HANDLE)$/

function command(text: string) {
  let program = true
  const word = (said: string) => {
    if (program) {
      program = false
      return tag('program', said)
    }
    const [, name, value] = /^(OPENKEN_TOKEN=)(.+)$/.exec(said) ?? []
    if (value) return escape(name) + tag('hole', value)
    return hole.test(said) ? tag('hole', said) : /^--?\w/.test(said) ? tag('flag', said) : escape(said)
  }
  return text.replace(/'[^']*'|"[^"]*"|\\\n|[\n|]|[^\S\n]+|[^\s|]+/g, (part) => {
    if (/^['"]/.test(part)) return tag('quoted', part)
    if (part === '\\\n') return tag('joint', '\\') + '\n'
    if (!part.trim() || part === '|') {
      if (/[\n|]/.test(part)) program = true
      return part === '|' ? tag('joint', part) : part
    }
    // A setting in front of a command is not the command.
    return program && /^OPENKEN_URL=/.test(part) ? escape(part) : word(part)
  })
}
const json = (text: string) =>
  text.replace(/("[^"]*")(:?)|\b\d+\b|[{}[\],…]+|[^"{}[\],…\d]+/g, (part, string, colon) =>
    string
      ? tag(colon ? 'flag' : 'quoted', string) + colon
      : /^\d/.test(part)
        ? tag('hole', part)
        : /^[{}[\],…]/.test(part)
          ? tag('joint', part)
          : escape(part),
  )
// Colours for the examples in the docs. One word by itself, such as an address or a token, stays plain.
export const paint = (text: string) =>
  text.startsWith('{') ? json(text) : /\s/.test(text) ? command(text) : escape(text)
// What a command prints is plain, and JSON is not.
export const printed = (text: string) => (text.startsWith('{') ? json(text) : escape(text))
