import assert from 'node:assert/strict'
import { openapi, type Operation, type Schema } from '../src/openapi.ts'

// Holds what the API answers against the description of it, so that neither changes without the other.
export const described = openapi(new URL(process.env.BETTER_AUTH_URL!).origin)
const schemas: Record<string, Schema> = described.components.schemas
const is: Record<string, (value: unknown) => boolean> = {
  null: (v) => v === null,
  string: (v) => typeof v === 'string',
  integer: Number.isInteger,
  boolean: (v) => typeof v === 'boolean',
  array: Array.isArray,
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
}
const formats: Record<string, RegExp> = {
  'date-time': /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/,
  date: /^\d{4}-\d\d-\d\d$/,
  uri: /^https?:\/\/\S+$/,
}
// Everything that is wrong with a value. A property that the description does not name is wrong too.
export function wrong(value: unknown, schema: Schema, at = ''): string[] {
  if (schema.$ref) return wrong(value, schemas[schema.$ref.split('/').at(-1)!], at)
  if (schema.anyOf) {
    const tries = schema.anyOf.map((s) => wrong(value, s, at))
    return tries.reduce((best, now) => (now.length < best.length ? now : best))
  }
  const types = [schema.type ?? []].flat()
  if (types.length && !types.some((t) => is[t](value)))
    return [`${at || 'It'} is ${JSON.stringify(value)}, not ${types.join(' or ')}`]
  const found: string[] = []
  if (schema.enum && !schema.enum.includes(value as string))
    found.push(`${at} is ${JSON.stringify(value)}, not one of ${schema.enum.join(', ')}`)
  if (typeof value === 'string') {
    const pattern = schema.pattern ? new RegExp(schema.pattern) : formats[schema.format ?? '']
    if (pattern && !pattern.test(value)) found.push(`${at} is ${value}, not ${pattern}`)
  }
  if (Array.isArray(value) && schema.items)
    for (const [i, item] of value.entries()) found.push(...wrong(item, schema.items, `${at}[${i}]`))
  if (is.object(value) && schema.properties) {
    const has = value as Record<string, unknown>
    for (const key of schema.required ?? []) if (!(key in has)) found.push(`${at}.${key} is missing`)
    for (const [key, item] of Object.entries(has))
      if (schema.properties[key]) found.push(...wrong(item, schema.properties[key], `${at}.${key}`))
      else if (!schema.additionalProperties) found.push(`${at}.${key} is not described`)
  }
  return found
}

const own = '[a-f0-9]{16}',
  holes: Record<string, string> = { version: '\\d+', paper: `(?:${own}|(?!${own}/|${own}$).+?)` }
const operations = Object.entries(described.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    method: method.toUpperCase(),
    // The ones with an edition in them, and the longest, are looked for first.
    path,
    pattern: new RegExp(
      '^' +
        path
          .replaceAll('.', '\\.')
          .replace(/\{(\w+)\}/g, (_, name) =>
            name === 'paper' && path.includes('{version}') ? own : (holes[name] ?? '[^/]+'),
          ) +
        '$',
    ),
    operation: operation as Operation,
  })),
)
operations.sort((a, b) => b.path.length - a.path.length)
export const named = (method: string, path: string) =>
  operations.find((o) => o.method === method && o.pattern.test(path))?.operation

// The ones a suite has had an answer from.
export const answered = new Set<string>()
// How the moot command and apps sign in. The first is nothing for another program to build on, and the second is OAuth. Then the
// addresses where copies of the command from before 0.4 vote, and start an edition.
export const ours = /^\/api\/(auth\/|oauth\/|login|logout)|\/vote$|\/revise$/
export async function matches(
  method: string,
  address: string,
  body: FormData | Record<string, unknown> | undefined,
  res: Response,
  signed: boolean,
) {
  const url = new URL(address),
    path = url.pathname.replace(/%2f/gi, '/')
  if (!/^\/api\//.test(path) || ours.test(path)) return
  const said = await res.clone().text()
  const operation = named(method, path)
  if (res.status >= 400) {
    assert.deepEqual(wrong(JSON.parse(said), schemas.Error), [], method + ' ' + path)
    return assert(
      res.status !== 401 || !operation || operation.security.length,
      path + ' needs a token.',
    )
  }
  assert(operation, `${method} ${path} is not in src/openapi.ts.`)
  if (res.status >= 300) return
  const says = `${method} ${path} is not what src/openapi.ts says. `
  for (const name of url.searchParams.keys())
    assert(
      operation.parameters?.some((p) => p.in === 'query' && p.name === name),
      says + name,
    )
  const { security } = operation
  assert(signed || !security.length || security.some((s) => !s.token), says + 'It needs no token.')
  const answer = operation.responses[res.status]
  assert(answer && 'content' in answer, says + 'It answered ' + res.status)
  assert.deepEqual(wrong(JSON.parse(said), answer.content['application/json'].schema), [], says)
  if (body) {
    const { content } = operation.requestBody!
    if (body instanceof FormData) {
      const { properties, required } = content['multipart/form-data'].schema,
        names = [...new Set(body.keys())]
      assert.deepEqual(
        [...names.filter((n) => !properties![n]), ...required!.filter((n) => !names.includes(n))],
        [],
        says,
      )
    } else assert.deepEqual(wrong(body, content['application/json'].schema), [], says)
  }
  answered.add(operation.operationId)
}
