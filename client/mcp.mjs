import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import metadata from './package.json' with { type: 'json' }
import skill from './skill.mjs'

// An agent gets the tools its token allows. Without one that works it can still read, and it knows
// what to ask for.
export async function serve(client, operations) {
  let permissions = [],
    missing = 'They are not signed in to OpenKen.'
  if (client.token())
    try {
      ;({ permissions } = await client.request('/api/me', { privateRead: true }))
    } catch (e) {
      missing = 'Their OpenKen token did not work: ' + e.message
      console.error(missing)
    }
  const server = new McpServer(
    { name: 'openken', version: metadata.version },
    {
      instructions:
        skill +
        (permissions.length
          ? ''
          : '\n\nFor now you can only read. ' +
            missing +
            ' If they want you to vote and comment, ask them to run openken login in a terminal and restart you.'),
    },
  )
  for (const [name, op] of Object.entries(operations)) {
    if (op.permission ? !permissions.includes(op.permission) : op.mine && !permissions.length) continue
    server.registerTool(
      'openken_' + name,
      {
        title: op.title,
        description: op.description,
        inputSchema: op.schema,
        annotations: { readOnlyHint: !op.permission, openWorldHint: true },
      },
      async (input) => {
        const data = await op.run(op.schema.parse(input))
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
      },
    )
  }
  await server.connect(new StdioServerTransport())
}
