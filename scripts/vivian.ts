import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient, HttpError, serverUrl } from '../packages/client-runtime/index.ts'
import {
  isBusinessOrMcpInvocation,
  runBusinessCli,
} from '../packages/client-runtime/business-mcp.ts'
import { jsonPost, type Api, type Conversation, type Message } from '../packages/contracts/index.ts'
import type { AgentSettings } from '../packages/contracts/agent.ts'
import type { ExecutionTarget } from '../packages/contracts/device.ts'
import type { Dashboard } from '../packages/personal/types.ts'

const help = `Usage: pnpm fioly <command> [argument] [--server URL] [--demo user1|user2|admin]

  status               Server health and capabilities
  tools                Search providers and discovered read-only MCP tools
  devices              List registered devices on this account
  groups               Joined groups, member and unread counts
  skills | tasks       Personal skills or scheduled work
  models               Available models, reasoning levels and usage
  model ID [--reasoning off|low|medium|high]
  run ID               Inspect a run you requested
  ask "question"       Send to your private assistant and wait for its reply
                       Use --device ID to choose a device and --handoff to allow server continuation
  search "keywords"    Ask the assistant for a sourced web search

Business Command Gateway & MCP (requires VIVIAN_AGENT_TOKEN=vba_*):
  business catalog [--json]
  business describe [--json]
  business preview <commandId> [--input <file|json>] [--json]
  business exec <commandId> [--input <file|json>] [--idempotency-key <key>] [--expected-revision <n>] [--json]
  business approvals [list|get <id>|cancel <id>] [--json]
  business member search [--query <text>] [--json]
  business employee create --input <file|json> [--json]
  business service list [--json]
  business task list [--json]
  mcp [--base-url URL] Start stdio MCP server over vba_* delegated token

Use VIVIAN_SERVER, VIVIAN_TOKEN or VIVIAN_EMAIL and VIVIAN_PASSWORD for legacy personal commands.
Use VIVIAN_URL (default http://127.0.0.1:4173) and VIVIAN_AGENT_TOKEN (vba_*) for business and mcp commands.
--demo is restricted to local development and is rejected for business and mcp commands. Use --request-id ID for safe send retries.`

async function ask(api: Api, text: string, requestId: string, execution?: ExecutionTarget) {
  const rooms = await api<Conversation[]>('/api/conversations')
  const main = rooms.find((room) => room.kind === 'main')
  if (!main) throw new Error('No personal assistant conversation is available.')
  const path = '/api/conversations/' + encodeURIComponent(main.id) + '/messages'
  const source = await api<Message>(path, jsonPost({ text, clientMessageId: requestId, execution }))
  const deadline = performance.now() + 185_000
  let interval = 120
  while (performance.now() < deadline) {
    const entries = await api<Message[]>(path + '?after=' + source.seq)
    const reply = entries.find((row) => row.replyTo === source.id && row.runId)
    if (reply && reply.status !== 'streaming') {
      if (reply.status !== 'sent') process.exitCode = 1
      return {
        requestId,
        runId: reply.runId,
        status: reply.status,
        answer: reply.text,
        tools: reply.toolSteps,
      }
    }
    await delay(interval)
    interval = Math.min(1250, interval * 2)
  }
  throw new Error('Still waiting for a reply. Check the app or reuse --request-id ' + requestId)
}

async function main() {
  const rawArgv = process.argv.slice(2)
  if (isBusinessOrMcpInvocation(rawArgv)) {
    const exitCode = await runBusinessCli(rawArgv)
    if (exitCode !== 0) process.exitCode = exitCode
    return undefined
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      demo: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      reasoning: { type: 'string' },
      device: { type: 'string' },
      handoff: { type: 'boolean' },
      'request-id': { type: 'string' },
    },
  })
  const [command, ...args] = positionals
  if (!command || values.help || command === 'help') return console.log(help)
  const input = args.join(' ').trim()
  const server = serverUrl(values.server || process.env.VIVIAN_SERVER || 'http://127.0.0.1:4310')
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(server).hostname)
  if (!local && !server.startsWith('https:')) throw new Error('Use HTTPS for a remote server.')
  const client = createClient(server)
  if (command === 'status') return client.api('/api/server-info')
  if (values.handoff && !values.device) throw new Error('Choose a device for --handoff.')
  if (values.device !== undefined && (!values.device.trim() || !['ask', 'search'].includes(command))) {
    throw new Error('Use --device ID with ask or search.')
  }
  if (
    !['devices', 'groups', 'skills', 'tasks', 'models', 'model', 'tools', 'ask', 'search', 'run'].includes(
      command,
    )
  ) {
    throw new Error('Unknown command. Run pnpm fioly --help.')
  }
  if (!input && ['ask', 'search', 'model', 'run'].includes(command))
    throw new Error('Provide an argument for ' + command)
  const demo = values.demo
  const sessionPost = (body: object) => ({
    ...jsonPost(body),
    headers: { 'Content-Type': 'application/json', Origin: server },
  })
  let token = demo ? undefined : process.env.VIVIAN_TOKEN
  const temporary = !token
  if (temporary) {
    if (
      demo &&
      (!local ||
        !['user1', 'user2', 'admin'].includes(demo) ||
        !(await client.api<{ development: boolean }>('/api/server-info')).development)
    ) {
      throw new Error('Use a local development server and --demo user1, user2 or admin.')
    }
    const email = demo ? demo + '@example.test' : process.env.VIVIAN_EMAIL
    const password = demo ? '123qwe' : process.env.VIVIAN_PASSWORD
    if (!email || !password)
      throw new Error('Set VIVIAN_TOKEN or both VIVIAN_EMAIL and VIVIAN_PASSWORD, or use --demo locally.')
    token = (await client.api<{ token: string }>('/api/login', sessionPost({ email, password }))).token
    if (!token) throw new Error('The server did not return a session.')
  }
  const { api } = createClient(server, token)
  try {
    switch (command) {
      case 'devices':
        return await api('/api/devices')
      case 'tools':
        return await api('/api/tools/status')
      case 'run':
        return await api('/api/agent/runs/' + encodeURIComponent(input))
      case 'models':
        return await api('/api/agent/settings')
      case 'model': {
        const settings = await api<AgentSettings>('/api/agent/settings')
        const model = settings.models.find((item) => item.id === input)
        const reasoning = values.reasoning ?? model?.levels[0]
        if (!model || !model.levels.some((level) => level === reasoning))
          throw new Error('Check the model ID and reasoning levels with pnpm fioly models.')
        return await api('/api/agent/settings', jsonPost({ model: input, reasoning }))
      }
      case 'groups': {
        const rooms = await api<Conversation[]>('/api/conversations')
        const groups = rooms
          .filter((room) => room.kind === 'group')
          .map((room) => ({
            id: room.id,
            title: room.title,
            members: room.members.length,
            unread: room.unread,
          }))
        return { count: groups.length, groups }
      }
      case 'tasks': {
        const { plans } = await api<Dashboard>('/api/personal')
        return plans.map(({ id, text, status, mode, next, zone }) => ({ id, text, status, mode, next, zone }))
      }
      case 'skills': {
        const { skills } = await api<Dashboard>('/api/personal')
        return skills.map(({ id, name, enabled }) => ({ id, name, enabled }))
      }
      case 'search':
      case 'ask': {
        const requestId = values['request-id'] || crypto.randomUUID()
        console.error('Request ID ' + requestId)
        const question =
          command === 'search' ? '请使用 web_search 联网搜索，注明标题与来源网址。检索词：' + input : input
        const target = values.device
          ? { deviceId: values.device.trim(), allowHandoff: !!values.handoff }
          : undefined
        return await ask(api, question, requestId, target)
      }
    }
  } finally {
    if (temporary)
      await api('/api/logout', sessionPost({})).catch(() =>
        console.error('Could not revoke the temporary session.'),
      )
  }
}

main()
  .then((result) => {
    if (result !== undefined) console.log(JSON.stringify(result, null, 2))
  })
  .catch((error) => {
    console.error(
      JSON.stringify({ status: error instanceof HttpError ? error.status : undefined, error: error.message }),
    )
    process.exitCode = 1
  })
