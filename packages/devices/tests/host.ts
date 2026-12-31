import { Hono } from 'hono'
import { createCommunity } from '../../../modules/community/index.ts'
import { testServer } from '../../auth/testing.ts'
import type { DeviceSession } from '../../contracts/device-server.ts'
import { UserError, type AppEnv, type Run, type Services } from '../../contracts/server.ts'
import { createChat } from '../../messaging/index.ts'
import { createDeviceBroker, mountCommunityDeviceRoutes } from '../index.ts'

export async function host(path?: string, withCommunity = false) {
  const server = await testServer(path)
  const { app, db, notify } = server
  const runs: Run[] = []
  const session: DeviceSession = {
    tools: [{ name: 'device_time', description: 'time', parameters: { type: 'object' } }],
    async step(step) {
      if (step.kind === 'finish') return { kind: 'done' }
      if (step.kind === 'tool') return { kind: 'result', result: step.local ?? { text: 'tool' } }
      return { kind: 'turn', turn: { text: 'model', calls: [] } }
    },
    answer: () => 'model',
    handoff: async () => 'handoff',
  }
  const services: Services = {
    db, notify, users: server.auth.users, dir: '', community: true,
    personal: {
      profile: () => ({ assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false }),
      context: () => ({ instructions: '', tools: [] }), observe() {}, start() {}, close() {},
    },
    files: {
      verify: (_, files) => files, context: () => ({ instructions: '', tools: [] }), close() {},
    },
    async respond(run, _, signal) {
      runs.push(run)
      if (!run.execution) return 'server'
      return broker.dispatch(run, session, signal)
    },
    get chat() { return chat },
  }
  if (withCommunity) services.communityModule = createCommunity(app, services)
  const broker = createDeviceBroker(app, services)
  services.devices = broker
  const chat = createChat(app, services)
  const routes = new Hono<AppEnv>()
  routes.onError(error => {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status })
    throw error
  })
  if (withCommunity) mountCommunityDeviceRoutes(routes, db)
  routes.route('/', app)
  chat.pump()
  function close() {
    chat.close()
    broker.close()
    services.communityModule?.close()
    server.close()
  }
  return { ...server, app: routes, broker, chat, session, services, runs, close }
}
