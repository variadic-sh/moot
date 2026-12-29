import { slug, undated } from './names.ts'
import type { Found } from './records.ts'
import { fromOpenAI } from './subjects.ts'
import { answer, decoded, each, flowed, there } from './web.ts'

// Papers that AI labs publish straight from their models. No archive or journal has these. Each lab keeps its own in a
// repository on GitHub, and nobody can comment on them there.
const raw = 'https://raw.githubusercontent.com/',
  site = 'https://github.com/'

// GitHub's Markdown as the text of a paper: formulas in dollars, and nothing else marked up.
function plain(text: string) {
  return flowed(
    text
      .replace(/<!--[^]*?-->/g, '')
      .replace(/\$`([^`]*)`\$/g, (_, formula: string) => `$${formula.trim()}$`)
      .split(/(\$[^$]*\$)/)
      .map((part, i) =>
        i % 2
          ? part
          : decoded(
              part
                .replace(/<su([bp])>([^]*?)<\/su\1>/g, (_, which, inner: string) => {
                  const small = inner.replace(/<[^<>]*>|\*/g, '').trim()
                  return small && `$${which === 'b' ? '_' : '^'}{${small}}$`
                })
                .replace(/<\/?[a-z][^<>]*>/gi, '')
                .replace(/!?\[([^\]]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*\)/g, '$1')
                .replace(/(?<!\*)\*(?=\S)([^*]*[^*\s])\*(?!\*)/g, '$1')
                .replace(/\*{2,3}(?=\S)([^*]*[^*\s])\*{2,3}/g, '$1')
                .replace(/`([^`]*)`/g, '$1'),
            ),
      )
      .join(''),
  )
}

// OpenAI lists every manuscript with its abstract in one file, sorts them into fields in another, and says in a third which
// ones have their main result proved in Lean.
export function readOpenAI(contents: string, overview: string, lean: string): Found[] {
  const at = site + 'openai/math/',
    fields = new Map<string, string>(),
    proved = new Set([...lean.matchAll(/^\s+id: \.\.\/preprints\/(.+?)\/[^/\s]+$/gm)].map((m) => m[1])),
    named = new Set<string>()
  let field = ''
  for (const [, heading, folder] of overview.matchAll(
    /\\cataloguesection\{([^{}]*)\}|\/preprints\/([^/{}]+)\//g,
  ))
    if (heading) field = heading
    else fields.set(folder, field)
  const list = contents.matchAll(
    /^&emsp;\[(.+)\]\((preprints\/([^/\n]+)\/[^/\n]+\.pdf)\).*\n+([^]*?)\n+<\/td>/gm,
  )
  return each(list, ([, title, file, folder, abstract]) => {
    const { name, date } = undated(folder),
      created = Date.parse(date.replaceAll('-', ' ') + ' UTC')
    if (!created) return null
    // Two manuscripts can have the same name. The second one keeps its date.
    const paper = 'openai/' + (named.has(name) ? slug(folder) : name)
    named.add(name)
    const path = encodeURI(file)
    return {
      paper,
      doi: null,
      title: plain(title).replaceAll('\n\n', ' '),
      authors: ['OpenAI'],
      abstract: plain(abstract),
      created: new Date(created).toISOString(),
      venue: null,
      license: 'Apache 2.0',
      boards: fromOpenAI(fields.get(folder)),
      link: at + 'tree/main/' + path.slice(0, path.lastIndexOf('/')),
      pdf: raw + 'openai/math/main/' + path,
      proof: proved.has(folder) ? at + 'tree/main/lean' : null,
    }
  })
}
// Anthropic's notes have a number each. A note's own page starts with what it is about.
export function readNote(
  folder: string,
  text: string,
  created: string,
  pdf: string | null,
): Found | null {
  const [, number, title] = /^# (\d{6}): (.+)$/m.exec(text) ?? [],
    [, by, rest] = /^By (.+)\.$([^]*)/m.exec(text) ?? []
  if (!number || !by || !folder.startsWith(number)) return null
  const about: string[] = []
  for (const part of rest.trim().split(/\n\s*\n/)) {
    if (/^#/.test(part) || about.join().length > 1500) break
    // Lists, tables, and code are left out, and so is a sentence that only leads up to one.
    if (/^(?:[|>]|```|\$\$|[-*] |\d+\. |!\[)/.test(part)) {
      if (about.join().length > 300) break
      continue
    }
    const words = plain(part).replace(/(^|[.!?]["”)]*\s+)[^.!?]*[^.!?"”)\s]$/, '$1')
    if (words.trim()) about.push(words.trim())
  }
  return {
    paper: 'anthropic/' + number,
    doi: null,
    title: plain(title),
    authors: [by],
    abstract: about.join('\n\n'),
    created,
    venue: null,
    license: 'CC0 1.0',
    boards: ['Cryptography'],
    link: site + 'anthropics/crypto-notes/tree/main/notes/' + folder,
    pdf,
    proof: null,
  }
}

// When a repository last changed, if that was since a day. GitHub's API answers an address only 60 times an hour, and others may
// share the one this has, so this reads the pages that GitHub shows to people.
async function changed(repository: string, from: string | null) {
  const feed = await answer(`${site}${repository}/commits/main.atom`, 1000),
    last = /<updated>([^<]+)</.exec(feed)?.[1]
  if (!last) throw Error('GitHub does not say when ' + repository + ' changed.')
  return !from || last.slice(0, 10) >= from ? last : null
}
// Each reads the whole of its repository when that has changed since a day, or when nobody has read it yet. Once a day is enough.
async function* openai(from: string | null, until: string) {
  if (from === until || !(await changed('openai/math', from))) return
  const [contents, overview, lean] = await Promise.all(
    ['CONTENTS.md', 'overview.tex', 'lean/formalization.yaml'].map((file) =>
      answer(raw + 'openai/math/main/' + file, 100),
    ),
  )
  yield readOpenAI(contents, overview, lean)
}
async function* anthropic(from: string | null, until: string) {
  const created = from !== until && (await changed('anthropics/crypto-notes', from))
  if (!created) return
  const shown = await answer(site + 'anthropics/crypto-notes/tree/main/notes', 1000),
    folders = new Set([...shown.matchAll(/notes\/(\d{6}-[\w-]+)/g)].map((m) => m[1]))
  if (!folders.size) throw Error('GitHub shows no notes.')
  for (const name of folders) {
    const at = raw + 'anthropics/crypto-notes/main/notes/' + name,
      pdf = `${at}/${name.slice(7)}.pdf`
    const text = await answer(at + '/README.md', 100)
    const note = readNote(name, text, created, null)
    if (note) yield [{ ...note, pdf: (await there(pdf)) ? pdf : null }]
  }
}
export const labs = {
  OpenAI: { repository: 'openai/math', list: openai },
  Anthropic: { repository: 'anthropics/crypto-notes', list: anthropic },
}
