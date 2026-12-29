// What a paper is called wherever it came out: its arXiv ID, or else its DOI. These patterns go in a route, so they have no
// braces.
export const arxiv = '[0-9][0-9][0-9][0-9]\\.[0-9][0-9v]+|[a-zA-Z.-]+/[0-9][0-9v]+'
export const outside = `${arxiv}|10\\.[0-9]+/.+`
const whole = {
  arxiv: /^(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]{2,})?\/\d{7})(?:v\d+)?$/i,
  // Not one with a character nobody can see.
  doi: /^10\.\d{4,9}\/[^\s\p{C}]+$/u,
}
// Whether a name is an arXiv ID. Every one of those is a DOI too, 10.48550/arXiv.ID, and is only ever written the short way here.
export const isArxiv = (name: string) => !name.startsWith('10.')
// The one way each name is written, or nothing when it is not one.
export function called(text: string) {
  const plain = text.replace(/^10\.48550\/arxiv\./i, '')
  const id = whole.arxiv.exec(plain)?.[1]
  // math.GT/0309136 is the older way to write math/0309136.
  if (id) return id.includes('/') ? id.toLowerCase().replace(/\.[a-z-]+\//, '/') : id
  return whole.doi.test(plain) && plain.length <= 300 ? plain.toLowerCase() : null
}
// The paper someone means by what they typed or pasted: a name, or a link to a page that has one in its address.
export function meant(input: string) {
  const text = input
    .trim()
    .replace(/^(?:arxiv|doi):\s*/i, '')
    .replace(/^(?=[\w-]+(\.[\w-]+)*\.[a-z]+\/)/i, 'https://')
  if (!/^https?:\/\//i.test(text)) return called(text)
  const url = URL.canParse(text) ? new URL(text) : null
  if (!url) return null
  let path = url.pathname
  try {
    path = decodeURIComponent(path)
  } catch {}
  const host = url.hostname.replace(/^www\./, '')
  if (/(^|\.)arxiv\.org$/.test(host))
    return called(path.replace(/^\/(?:abs|pdf|html|format)\//, '').replace(/\.pdf$/, ''))
  if (host === 'nature.com') return called('10.1038/' + path.split('/')[2])
  const doi = /10\.\d{4,9}\/\S+/.exec(path + (url.searchParams.get('id') ?? ''))?.[0]
  if (!doi || host.endsWith('doi.org')) return doi ? called(doi) : null
  // What a publisher adds after the DOI names one page of the paper, or one version of a preprint.
  return called(
    doi
      .replace(/\/(?:abstract|full|pdf|epdf|html|meta|summary)$/, '')
      .replace(/(?:v\d+)?(?:\.(?:full|abstract))?(?:\.pdf)?$/, ''),
  )
}
// Its address here. A DOI can have any character in it.
export const at = (paper: string) => '/papers/' + encodeURI(paper).replace(/[?#]/g, encodeURIComponent)
// The page of an edition, or of a paper that came out somewhere else and has none here.
export const page = (p: { paper: string; number?: number | null }) =>
  at(p.paper) + (p.number ? '/v' + p.number : '')
// Where a paper came out: arXiv, the preprint server or journal that has it, or here.
export const origin = (p: {
  paper: string
  authors?: unknown
  venue?: string | null
  number?: number | null
}) => (p.authors ? (isArxiv(p.paper) ? 'arXiv' : p.venue || 'DOI') : p.number ? 'OpenKen' : null)
