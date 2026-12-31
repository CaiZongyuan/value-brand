import { jsonPost } from '../../contracts'
import { t } from '../../ui/i18n'
import type { WidgetHost } from '../widgets/types'
import { newId } from '../widgets/store'
import type { ProjectCall, ProjectRecord, ProjectVersion } from './contract'
import { createProjectData } from './data'
import { runLocalFunction } from './functions'
import { getProject, listProjects } from './store'
import { builtIns, entrySource, projectFunction } from './runner'
import type { useApprovals } from './approvals'

type Approvals = ReturnType<typeof useApprovals>
const endpoint = '/api/light-apps/functions'

export async function clearFunctions(host: WidgetHost, id: string) {
  if (!host.api || !host.serverFunctions) throw new Error(t('当前实例不支持服务器函数。', 'Server functions are unavailable.'))
  await host.api(endpoint + '/' + encodeURIComponent(id), { method: 'DELETE' })
}

function checkVersion(record: ProjectRecord | undefined, version: ProjectVersion) {
  if (record?.versions.at(-1)?.number !== version.number) {
    throw new Error(t('应用已更新或移除，请重新打开。', 'App changed or removed. Reopen it.'))
  }
}

export async function invokePlugin(scope: string, id: string, version: ProjectVersion, input: unknown, signal: AbortSignal) {
  async function execute() {
    signal.throwIfAborted()
    checkVersion(await getProject(scope, id), version)
    const data = createProjectData(scope, id, false)
    const db = await data({ op: 'state.get', args: [] }) as Record<string, unknown>
    const output = await runLocalFunction(entrySource(version.project), input, db, signal)
    signal.throwIfAborted()
    checkVersion(await getProject(scope, id), version)
    signal.throwIfAborted()
    await data({ op: 'state.set', args: [output.db] })
    return output.result
  }
  if (navigator.locks) return navigator.locks.request('fioly:plugin:' + JSON.stringify([scope, id]), { signal }, execute)
  return execute()
}

export function applicationCalls(host: WidgetHost, id: string, version: ProjectVersion, review: Approvals, signal: AbortSignal) {
  const { project } = version
  const data = createProjectData(host.scope, id, false)
  const valid = async () => {
    signal.throwIfAborted()
    checkVersion(await getProject(host.scope, id), version)
    signal.throwIfAborted()
  }
  return async (call: ProjectCall) => {
    signal.throwIfAborted()
    if (call.op !== 'server' && call.op !== 'plugin') return data(call)
    const [name, input = null] = call.args
    if (typeof name !== 'string' || !name.trim() || name.length > 160 || call.args.length > 2) throw new Error('Invalid request')
    const content = JSON.stringify(input, null, 2)
    if (typeof content !== 'string' || content.length > 65536) throw new Error(t('输入太长。', 'Input too long.'))
    await valid()
    if (call.op === 'server') {
      if (!host.api || !host.serverFunctions || !host.server) throw new Error(t('当前实例不支持服务器函数。', 'Server functions are unavailable.'))
      const source = projectFunction(project, name)
      const requestId = newId()
      await review.approve({ title: t('运行服务器函数？', 'Run a server function?'),
        detail: t('将此函数的代码和下列参数发送给 ', 'Send this function and input to ') + host.server + ' · ' + project.title + ' / ' + name +
          t('。函数可更新它在服务器上的数据，结果返回此应用。', '. The function can update its server data and return a result to this app.'),
        content, source,
      }, signal)
      await valid()
      const response = await host.api<{ result: unknown }>(endpoint + '/run', {
        ...jsonPost({ projectId: id, name, source, input, requestId }), signal, cache: 'no-store',
      })
      return response.result
    }
    if (builtIns.has(name)) {
      return review.plugin(host, id, project.title, { name, input: input === null ? '' : typeof input === 'string' ? input : content }, signal)
    }
    const matches = (await listProjects(host.scope)).filter(item => {
      const installed = item.versions.at(-1)?.project
      return installed?.kind === 'plugin' && (item.id === name || installed.title === name)
    })
    if (matches.length !== 1) throw new Error(t('请按已发布插件的唯一名称或编号调用。', 'Use the unique name or ID of a published plugin.'))
    const plugin = matches[0]
    const installed = plugin.versions.at(-1)!
    await review.approve({ title: t('调用本机插件？', 'Run a local plugin?'),
      detail: project.title + ' → ' + installed.project.title + ' · v' + installed.number + ' · ' + plugin.id +
        t('。插件可更新本机记录，结果返回调用应用。', '. The plugin can update its local data and return results to the app.'),
      content, source: entrySource(installed.project),
    }, signal)
    await valid()
    return invokePlugin(host.scope, plugin.id, installed, input, signal)
  }
}
