import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { Hono } from 'hono'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import type { Pool } from 'pg'
import { asker } from '../client/archive.mjs'
import { operations } from '../client/operations.mjs'
import skill from '../client/skill.mjs'
import { guide, lacking, site } from './oauth.ts'
import { agent, permissions, usual, type Permission } from './tokens.ts'
import { asset, type Ctx, type Env } from './views.ts'

// The tools of `moot mcp` at an address, for an agent with nowhere to run a command, such as one in a browser or on a
// phone. Each tool asks this site what the command would ask it.
export function hosted(app: Hono<Env>, pool: Pool) {
  const origin = site()
  // Checking files against their digest proves nothing on the server that keeps both.
  const offered = (request: ReturnType<typeof asker>) =>
    Object.entries(operations({ origin, request })).flatMap(([name, op]) =>
      name === 'verify'
        ? []
        : {
            name: 'moot_' + name,
            op,
            needs: op.permission as Permission | undefined,
            mine: 'mine' in op,
          },
    )
  // Nothing here runs a command.
  const about = skill.replace(/Each moot_ tool is also a command.*\n\n/, '')
  // Every app has to show a PNG, and only some show an SVG.
  const icons = [
    { src: origin + asset('icon.svg'), mimeType: 'image/svg+xml', sizes: ['any'] },
    { src: origin + asset('icon.png'), mimeType: 'image/png', sizes: ['256x256'] },
  ]
  const handler = createMcpHandler(({ requestInfo, authInfo }) => {
    const standing = authInfo
      ? `You are signed in as @${authInfo.extra!.handle}, who lets you ${authInfo.scopes.join(', ')}. Another tool asks them for more, so use one only when they want that.`
      : 'Nobody is signed in, and reading needs no account. Any other tool first asks the person you work for to sign in, so use one only when they want that.'
    const server = new McpServer(
      { name: 'moot', title: 'Moot', version: '1.0.0', websiteUrl: origin, icons },
      { instructions: about + '\n\n' + standing, capabilities: { tools: { listChanged: false } } },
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
    for (const { name, op, needs, mine } of offered(
      asker(origin, () => authInfo?.token, { ask, unsigned: 'Sign in first.' }),
    ))
      server.registerTool(
        name,
        {
          title: op.title,
          description: op.description,
          inputSchema: op.schema,
          annotations: { readOnlyHint: op.reads ?? !needs, openWorldHint: true },
          // ChatGPT reads here which tools need a sign-in. It asks for what all of them name at once, so none names a
          // permission that few people need. It hears about that one when it uses the tool.
          _meta: {
            securitySchemes: [needs || mine ? { type: 'oauth2', scopes: usual } : { type: 'noauth' }],
          },
        },
        async (input: unknown) => {
          const data = await op.run(input)
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(data) }],
            structuredContent: data,
          }
        },
      )
    return server
  })

  // A refusal that tells the app where someone can sign in, or allow more. It then asks them, and tries again.
  function refuse(c: Ctx, status: 401 | 403, why: string, scopes: string[], id: unknown = null) {
    const error = status === 401 ? 'invalid_token' : 'insufficient_scope'
    const how = `Bearer error="${error}", error_description="${why}", resource_metadata="${guide()}", scope="${scopes.join(' ')}"`
    c.header('WWW-Authenticate', how)
    const result = {
      isError: true,
      content: [{ type: 'text', text: why }],
      // ChatGPT reads it here too.
      _meta: { 'mcp/www_authenticate': [how] },
    }
    return c.json({ jsonrpc: '2.0', id, result }, status)
  }
  const tools = new Map(
    offered(async () => {
      throw Error('Nothing asks through these.')
    }).map((tool) => [tool.name, tool]),
  )
  type Message = { id?: unknown; method?: string; params?: { name?: string } } | null
  // It takes no cookie, so any page anywhere may use it.
  app.use('/mcp', cors({ origin: '*', exposeHeaders: ['WWW-Authenticate'], maxAge: 86400 }))
  app.all('/mcp', async (c) => {
    // Someone who opens the address in a browser wants to know what it is.
    if (c.req.method === 'GET' && c.req.header('accept')?.includes('text/html'))
      return c.redirect('/cli#agents')
    const said: Message | Message[] = await c.req.raw
      .clone()
      .json()
      .catch(() => null)
    const calls = [said].flat().filter((message) => message?.method === 'tools/call'),
      used = calls.flatMap((call) => tools.get(String(call!.params?.name)) ?? []),
      needed = used.flatMap(({ needs }) => needs ?? []),
      all = (have: string[]) =>
        Object.keys(permissions).filter(
          (name) => have.includes(name) || needed.includes(name as Permission),
        ),
      id = Array.isArray(said) ? null : said?.id
    if (!c.req.header('authorization')) {
      if (used.some(({ needs, mine }) => needs || mine))
        return refuse(c, 401, 'Sign in to Moot to do this.', all(usual), id)
      return handler.fetch(c.req.raw)
    }
    let user
    try {
      user = await agent(c, pool)
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401)
        return refuse(c, 401, error.message, all(usual), id)
      throw error
    }
    const missing = needed.find((name) => !user.permissions.includes(name))
    if (missing) {
      const wanted = all(user.permissions)
      lacking(user.id, wanted)
      return refuse(c, 403, `Allow this app to ${missing} on Moot first.`, wanted, id)
    }
    const token = c.req.header('authorization')!.replace(/^\S+ /, '')
    return handler.fetch(c.req.raw, {
      authInfo: {
        token,
        clientId: user.agent!,
        scopes: user.permissions,
        extra: { handle: user.handle },
      },
    })
  })
}
