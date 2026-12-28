import assert from 'node:assert/strict'
import { UserError } from '../../contracts/server.ts'
import { fixture } from './app.ts'

// Explicit network smoke test. Only use the public documentation server, with no inherited token.
process.env.MCP_URL = 'https://learn.microsoft.com/api/mcp'
process.env.MCP_TOOLS = 'microsoft_docs_search'
delete process.env.MCP_TOKEN

const f = fixture()
const calls = [
  { name: 'web_search', input: { query: 'Node.js documentation' } },
  { name: 'read_webpage', input: { url: 'https://learn.microsoft.com/en-us/azure/' } },
  { name: 'mcp_list', input: {} },
  { name: 'mcp_query', input: { tool: 'microsoft_docs_search', arguments: { query: 'What is Azure App Service?' } } },
]

try {
  for (const { name, input } of calls) {
    const execute = f.use(name)
    for (const attempt of [1, 2]) {
      const start = performance.now()
      try {
        const output = await execute(input)
        const ms = Math.round(performance.now() - start)
        assert(Buffer.byteLength(output) <= 24000)
        const result = JSON.parse(output)
        if (name === 'web_search') {
          assert(result.results.length > 0 && result.results.length <= 5)
          const first = new URL(result.results[0].url)
          assert.match(first.protocol, /^https?:$/)
          console.log({ name, attempt, ms, source: result.source, count: result.results.length,
            first: first.origin + first.pathname, failures: result.failures })
        } else if (name === 'mcp_list') {
          assert.equal(result.tools[0]?.name, 'microsoft_docs_search')
          assert.equal(result.tools[0].arguments.query, 'string')
          console.log({ name, attempt, ms, tool: result.tools[0].name })
        } else {
          assert.match(result.text, /Azure/i)
          console.log({ name, attempt, ms, source: result.source, characters: result.text.length })
        }
      } catch (error) {
        const reason = error instanceof UserError ? error.message : 'Unexpected result format or content'
        console.error({ name, attempt, ms: Math.round(performance.now() - start), reason })
        process.exitCode = 1
      }
    }
  }
} finally {
  f.close()
}
