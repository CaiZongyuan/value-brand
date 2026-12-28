import { testServer } from '../../auth/testing.ts'
import type { DeviceSession } from '../../contracts/device-server.ts'
import type { Run, Services } from '../../contracts/server.ts'
import { createChat } from '../../messaging/index.ts'
import { createDeviceBroker } from '../index.ts'

export async function host(path?: string) {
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
  const broker = createDeviceBroker(app, services)
  services.devices = broker
  const chat = createChat(app, services)
  chat.pump()
  function close() {
    chat.close()
    broker.close()
    server.close()
  }
  return { ...server, broker, chat, session, services, runs, close }
}
