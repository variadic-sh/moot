import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import metadata from './package.json' with { type: 'json' }
import { instructions } from './skill.mjs'

// An agent gets the tools its token allows. Without one that works it can still read, and it knows
// what to ask for.
export async function serve(client, operations) {
  let permissions = [],
    missing = 'They are not signed in to Moot.'
  if (client.token())
    try {
      ;({ permissions } = await client.request('/api/me', { privateRead: true }))
    } catch (e) {
      missing = 'Their Moot token did not work: ' + e.message
      console.error(missing)
    }
  const server = new McpServer(
    { name: 'moot', version: metadata.version },
    {
      instructions:
        instructions(client.origin) +
        '\n\nEach moot_ tool is also a command. For moot_read, run `npx -y @mootphd/cli read`. Add --help for options.' +
        (permissions.length
          ? ''
          : '\n\nFor now you can only read. ' +
            missing +
            ' If they want you to vote and comment, ask them to run moot login in a terminal and restart you.'),
    },
  )
  for (const [name, op] of Object.entries(operations)) {
    if (op.permission ? !permissions.includes(op.permission) : op.mine && !permissions.length) continue
    server.registerTool(
      'moot_' + name,
      {
        title: op.title,
        description: op.description,
        inputSchema: op.schema,
        annotations: { readOnlyHint: op.reads ?? !op.permission, openWorldHint: true },
      },
      async (input) => {
        const data = await op.run(op.schema.parse(input))
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
      },
    )
  }
  await server.connect(new StdioServerTransport())
}
