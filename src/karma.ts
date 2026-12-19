// Raw votes order a feed. Only a bounded part of that attention enters the ledger.
export function interest(points: number) {
  return Math.max(-3, Math.min(3, points))
}
export function judgement(paper: boolean, result: 1 | -1, points: number) {
  const award = paper ? (result > 0 ? 12 : -24) : 4 * result
  return { author: award - (result < 0 ? Math.max(0, interest(points)) : 0), backer: 2 * result }
}
