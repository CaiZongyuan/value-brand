import { appointmentPlugin } from '../../contracts/appointment'
import { t } from '../../ui/i18n'
import { WidgetError } from '../widgets/engine'
import type { WidgetHost } from '../widgets/types'
import { invokeAppointment } from './appointment'
import type { ProjectCall, ProjectRecord, ProjectVersion } from './contract'
import { createProjectData, parseData, storedData } from './data'
import { runLocalFunction } from './functions'
import { access, notifyData, ProjectConflict } from './storage'
import { getProject, listProjects, storedRecord } from './store'
import { builtIns, entrySource, projectFunction } from './runner'
import type { useApprovals } from './approvals'

type Approvals = ReturnType<typeof useApprovals>

function checkVersion(record: ProjectRecord | undefined, version: ProjectVersion) {
  const current = record?.versions.at(-1)
  if (!current || current.number !== version.number || current.createdAt !== version.createdAt ||
      JSON.stringify(current.project) !== JSON.stringify(version.project)) throw new ProjectConflict()
}

async function invokeLocal(scope: string, id: string, version: ProjectVersion, input: unknown, signal: AbortSignal,
  fn?: { name: string; source: string; requiresMigration: boolean }) {
  async function execute() {
    signal.throwIfAborted()
    const initial = await access(scope, id, 'readonly', ['record', 'data'], row => {
      const record = storedRecord(row.record, id)
      checkVersion(record, version)
      const data = storedData(row.data)
      if (fn?.requiresMigration && !data.localFunctions) {
        throw new WidgetError(t('请先在「管理工程」核对旧函数数据和回执。', 'Review legacy function data and receipts in Manage project first.'))
      }
      const state = fn ? data.value.functions?.[fn.name] ?? {} : data.value.state
      return { generation: data.generation, revision: record!.revision, state }
    })
    const output = await runLocalFunction(fn?.source ?? entrySource(version.project), input, initial.state, signal)
    signal.throwIfAborted()
    await access(scope, id, 'readwrite', ['record', 'data'], (row, write) => {
      if (signal.aborted || storedRecord(row.record, id)?.revision !== initial.revision) throw new ProjectConflict()
      const current = storedData(row.data)
      const state = fn ? current.value.functions?.[fn.name] ?? {} : current.value.state
      if (current.generation !== initial.generation || JSON.stringify(state) !== JSON.stringify(initial.state)) throw new ProjectConflict()
      if (fn) {
        current.value.functions ??= {}
        current.value.functions[fn.name] = output.db
        current.localFunctions = true
      } else current.value.state = output.db
      write({ data: { ...current, value: parseData(current.value) } })
    })
    notifyData(scope, id)
    return output.result
  }
  const key = 'fioly:plugin:' + JSON.stringify([scope, id])
  if (navigator.locks) return navigator.locks.request(key, { signal }, execute)
  return execute()
}

export function invokePlugin(scope: string, id: string, version: ProjectVersion, input: unknown, signal: AbortSignal) {
  return invokeLocal(scope, id, version, input, signal)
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
      const source = projectFunction(project, name)
      await review.approve({ title: t('运行本机函数？', 'Run a local function?'),
        detail: project.title + ' · v' + version.number + ' / ' + name +
          t('。代码在本机沙箱内运行，可更新此函数的私人记录，并把结果返回应用。',
            '. Code runs in a local sandbox, can update this function’s private records and returns its result to the app.'),
        content, source,
      }, signal)
      return invokeLocal(host.scope, id, version, input, signal, {
        name, source, requiresMigration: !!(host.server || host.instance || host.api),
      })
    }
    if (name === appointmentPlugin) {
      return invokeAppointment(host, id, version, input, review.approve, valid, signal)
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
