// What a paper or a comment earns its author, from the sum of what its votes are worth. Each of the first ten counts in full,
// and after that every doubling adds 5, so the hundredth vote is worth less than the first. Votes never cost more than 3.
export function interest(credit: number) {
  return credit > 10 ? 10 + Math.round(5 * Math.log2(credit / 10)) : Math.max(-3, credit)
}
export const judgement = (paper: boolean, result: 1 | -1) => ({
  author: paper ? (result > 0 ? 12 : -24) : 4 * result,
  backer: 2 * result,
})
// What the author of a paper earns when someone established cites it, once for each person who does. With the works by one
// author that a voter's votes count on, that is what one person can do for another: too little to make them established.
export const citation = 5
export const most = 4

export type Account = { id: number; reputation: number; orcid?: string | null; moderator?: boolean }
// What people reach as their reputation grows, and what each of their votes is worth to an author from then on.
export const levels = [
  { name: 'New', from: 0, votes: 0 },
  { name: 'Contributor', from: 10, votes: 1 },
  { name: 'Senior', from: 100, votes: 2 },
  { name: 'Fellow', from: 1000, votes: 3 },
]
// An ORCID iD stands in for the first 10 points, except for someone whose work was voted below zero.
export function level(user: Omit<Account, 'id'>) {
  const known = (user.orcid || user.moderator) && user.reputation >= 0
  return levels.findLast((l) => user.reputation >= l.from) === levels[0] && known
    ? levels[1]
    : (levels.findLast((l) => user.reputation >= l.from) ?? levels[0])
}
export const established = (user: Omit<Account, 'id'>) => level(user).votes > 0
// How far someone is to the next level, for the bar on their page.
export function progress(user: Omit<Account, 'id'>) {
  const now = level(user),
    next = levels[levels.indexOf(now) + 1]
  return {
    ...now,
    next: next && {
      ...next,
      left: next.from - user.reputation,
      part: Math.max(0, Math.min(1, (user.reputation - now.from) / (next.from - now.from))),
    },
  }
}
