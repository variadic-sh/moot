import { readFileSync } from 'node:fs'

// Between the front matter and the first horizontal rule is what fits in an MCP greeting.
export function introduction(
  markdown = readFileSync(new URL('../skills/moot/SKILL.md', import.meta.url), 'utf8'),
) {
  return markdown.split(/^---$/m)[2].trim()
}

export function instructions(origin, markdown) {
  // The command ships as a single file. At build time it takes just the introduction with it.
  const intro = typeof MOOT_INTRO === 'string' ? MOOT_INTRO : introduction(markdown)
  return intro + '\n\nFull guide: ' + origin + '/skill.md'
}
