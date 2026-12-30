import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { Hono } from 'hono'
import { cors } from 'hono/cors'
import { asker } from '../client/archive.mjs'
import { operations } from '../client/operations.mjs'
import skill from '../client/skill.mjs'
import type { Env } from './views.ts'

// The tools of `openken mcp` at an address, for an agent with nowhere to run a command, such as one in a browser or on a
// phone. Each tool asks this site what the command would ask it.
export function hosted(app: Hono<Env>) {
  const { origin } = new URL(process.env.BETTER_AUTH_URL!)
  // Nothing here runs a command, and for now nothing here writes.
  const instructions =
    skill.replace(/Each openken_ tool is also a command.*\n\n/, '') +
    '\n\nHere you can only read. To vote and comment, the person you work for needs the openken command: ' +
    origin +
    '/cli'
  const handler = createMcpHandler(({ requestInfo }) => {
    const server = new McpServer(
      { name: 'openken', title: 'OpenKen', version: '1.0.0', websiteUrl: origin },
      { instructions, capabilities: { tools: { listChanged: false } } },
    )
    const ask: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      // The limits count by where a request came from.
      for (const name of ['x-openken-edge', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-for']) {
        const value = requestInfo!.headers.get(name)
        if (value) headers.set(name, value)
      }
      return app.fetch(new Request(url, { ...init, headers }))
    }
    const all = operations({ origin, request: asker(origin, () => undefined, { ask, unsigned: '' }) })
    for (const [name, op] of Object.entries(all)) {
      // Checking files against their digest proves nothing on the server that keeps both.
      if (op.permission || 'mine' in op || name === 'verify') continue
      server.registerTool(
        'openken_' + name,
        {
          description: op.description,
          inputSchema: op.schema,
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (input: unknown) => {
          const data = await op.run(input)
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
        },
      )
    }
    return server
  })
  // It takes no cookie, so any page anywhere may use it.
  app.use('/mcp', cors({ origin: '*', maxAge: 86400 }))
  app.all('/mcp', (c) =>
    // Someone who opens the address in a browser wants to know what it is.
    c.req.method === 'GET' && c.req.header('accept')?.includes('text/html')
      ? c.redirect('/cli#agents')
      : handler.fetch(c.req.raw),
  )
}
