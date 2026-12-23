import { diffLines, diffWordsWithSpace } from 'diff'

type Piece = { text: string; sign: '' | '+' | '-' }
// A run of text with what was added and taken out marked, or how many unchanged lines are left out here.
type Part = { pieces: Piece[] } | { same: number }
const signed = (p: { value: string; added?: boolean; removed?: boolean }): Piece => ({
  text: p.value,
  sign: p.added ? '+' : p.removed ? '-' : '',
})
// One passage against the one that took its place. Two that share little are shown one after the other.
export function words(before: string, after: string): Piece[] {
  const found = diffWordsWithSpace(before, after, { timeout: 200 })?.map(signed)
  const kept = found?.filter((p) => !p.sign).reduce((n, p) => n + p.text.trim().length, 0) ?? 0
  return found && kept * 3 > Math.min(before.length, after.length)
    ? found
    : [
        { text: before, sign: '-' },
        { text: after, sign: '+' },
      ]
}
// What changed between two texts, or nothing when they are too long and too different to compare in time.
export function compare(before: string, after: string): Part[] | null {
  const lines = diffLines(before.trimEnd() + '\n', after.trimEnd() + '\n', { timeout: 500 })
  if (!lines) return null
  const parts: Part[] = []
  for (let i = 0; i < lines.length; i++) {
    const { value, added, removed } = lines[i],
      next = lines[i + 1]
    if (removed && next?.added) {
      parts.push({ pieces: words(value, next.value) })
      i++
    } else if (added || removed) parts.push({ pieces: [signed(lines[i])] })
    else {
      // The nearest line with something on it, on the side of a change, says where in the text this is.
      const all = value.split('\n').filter((line) => line.trim())
      const above = i ? all.slice(0, 1) : [],
        below = i < lines.length - 1 ? all.slice(Math.max(above.length, all.length - 1)) : []
      const plain = (text: string) => ({ pieces: [{ text, sign: '' as const }] })
      parts.push(
        ...above.map(plain),
        { same: all.length - above.length - below.length },
        ...below.map(plain),
      )
    }
  }
  return parts.filter((p) => !('same' in p) || p.same)
}
