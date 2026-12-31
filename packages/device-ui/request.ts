import { externalTools, type DeviceCall } from '../contracts/device'
import { externalTarget, mcpConnection, runExternal } from '../device-client/external'
import type { Approval } from '../device-client/host'
import { imageCard } from '../contracts/image-card'
import { getLocale, t } from '../ui/i18n'
import type { DeviceAdapters, DeviceDataProps } from './index'
import { readNotes, type Note } from './notes'

type Health = Awaited<ReturnType<NonNullable<DeviceAdapters['readToday']>>>
export type Reading =
  | { kind: 'generated'; preview: string; content: string }
  | { kind: 'notes'; notes: Note[] }
  | { kind: 'health'; health: Health }
  | { kind: 'busy'; times: { start: string; end: string }[] }
  | { kind: 'files'; paths: string[] }
  | { kind: 'file'; text: string }

type Request = {
  title: string
  detail: string
  folder?: boolean
  action?: string
  read: (signal: AbortSignal) => Promise<Reading>
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return !value.startsWith('0000') && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
}

function relativeFile(value: unknown): value is string {
  if (typeof value !== 'string' || /[:\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) return false
  return value.split('/').every(part => part && !part.startsWith('.') && !/[. ]$/.test(part))
}

function time(value: string) {
  if (typeof value === 'string' && (/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value) || value === '24:00')) {
    return value
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) throw new Error('Invalid time')
  return new Date(value).toISOString()
}

export function requestFor(call: DeviceCall, props: DeviceDataProps & Pick<Approval, 'authorizeExternal'>): Request | undefined {
  const { adapters, storageKey, platform, authorizeExternal } = props
  const { name, args } = call
  if (!storageKey || call.completed || !args || typeof args !== 'object' || Array.isArray(args)) return
  const only = (key?: string) => Object.keys(args).every(arg => arg === key)
  const { query, date, path } = args
  const { readToday, readBusy, listFolder, readFile } = adapters
  if (externalTools.some(tool => tool === name)) {
    const target = externalTarget(storageKey, name, args)
    if (!target || !authorizeExternal) return
    const connection = mcpConnection(storageKey)
    const detail = name === 'read_webpage' ? target : target + '\n' + JSON.stringify(args, null, 2)
    return {
      title: t('在本机访问外部服务', 'Contact a service from this device'),
      detail: t('接收方和请求参数', 'Destination and input') + '\n' + detail,
      action: t('允许本次查询', 'Allow this query'),
      async read(signal) {
        const active = await authorizeExternal(signal)
        if (connection !== mcpConnection(storageKey) || target !== externalTarget(storageKey, name, args)) {
          throw new Error('Connection changed')
        }
        return { kind: 'file', text: await runExternal(storageKey, name, args, active) }
      },
    }
  }
  if (name === 'create_document' && Object.keys(args).length === 2 && typeof args.name === 'string' &&
    /\.(md|txt|csv)$/i.test(args.name) && !/[/\\:\p{C}]/u.test(args.name) && !args.name.startsWith('.') &&
    args.name.length <= 120 && typeof args.content === 'string' && args.content.length > 0 && args.content.length <= 12000) {
    const { content } = args
    return {
      title: t('生成文档', 'Create a document'), detail: args.name,
      action: t('在本机预览', 'Preview on this device'),
      read: async () => ({ kind: 'generated', preview: content, content }),
    }
  }
  if (name === 'create_image' && Object.keys(args).length === 2 && typeof args.title === 'string' &&
    args.title.length > 0 && args.title.length <= 18 && Array.isArray(args.lines) && args.lines.length > 0 &&
    args.lines.length <= 12 && args.lines.every(line => typeof line === 'string' && line.length > 0 && line.length <= 30)) {
    const { title, lines } = args
    return {
      title: t('生成行程卡', 'Create an itinerary card'), detail: '生活卡片.svg',
      action: t('在本机预览', 'Preview on this device'),
      read: async () => ({ kind: 'generated', preview: [title, ...lines].join('\n'), content: imageCard(title, lines) }),
    }
  }
  if (name === 'codemode' && only('code') && typeof args.code === 'string' && args.code.trim() &&
    args.code.length <= 12000 && globalThis.Worker) {
    const { code } = args
    return {
      title: t('本机计算', 'Run a local calculation'),
      detail: t('在隔离环境中运行以下代码。网络、文件和其他工具均已关闭。',
        'Run this code in isolation with network, file and tool access disabled.') + '\n' + code,
      action: t('在本机运行', 'Run on this device'),
      async read(signal) {
        const { runLocalFunction } = await import('../light-apps/projects/functions')
        const output = await runLocalFunction('function handle() {\n' + code + '\n}', null, {}, signal)
        return { kind: 'file', text: JSON.stringify(output.result) }
      },
    }
  }
  if (name === 'device_notes' && only('query') && (query === undefined || typeof query === 'string')) {
    const keyword = query?.trim().toLowerCase()
    return {
      title: t('读取本机私有备注', 'Read private notes'),
      detail: keyword ? t('查找包含以下文字的备注', 'Find notes containing') + '\n' + query :
        t('查看此账号在本机的备注，选择要分享的条目。', 'Review this account’s notes on this device and choose what to share.'),
      async read() {
        const notes = await readNotes(storageKey)
        return { kind: 'notes', notes: notes.filter(note => !keyword || note.text.toLowerCase().includes(keyword)) }
      },
    }
  }
  if (name === 'health_today' && only() && readToday) {
    return {
      title: t('读取今日健康摘要', 'Read today’s health summary'),
      detail: t('读取今天获准访问的步数、距离和睡眠时长。你可以逐项选择。',
        'Read available steps, distance and sleep for today. You can choose each item separately.'),
      read: async () => ({ kind: 'health', health: await readToday() }),
    }
  }
  if (name === 'calendar_busy' && only('date') && (date === undefined || validDate(date)) && readBusy) {
    return {
      title: t('查询日历忙闲', 'Check calendar availability'),
      detail: t('只读取忙碌时段的起止时间。', 'Read only the start and end of busy periods.') + '\n' +
        (date ?? t('今天（本机时间）', 'Today (local time)')),
      async read() {
        const rows = await readBusy(date)
        return { kind: 'busy', times: rows.map(row => ({ start: time(row.start), end: time(row.end) })) }
      },
    }
  }
  if (platform !== 'desktop' || !adapters.chooseFolder || !adapters.forgetFolder) return
  if (name === 'folder_list' && only() && listFolder) {
    return {
      title: t('列出授权目录中的文件', 'List files in the chosen folder'),
      detail: t('仅读取文件名和相对路径，你可以选择要分享的条目。',
        'Read only file names and relative paths. Choose which entries to share.'),
      folder: true,
      async read() {
        const paths = await listFolder()
        return { kind: 'files', paths: [...new Set(paths.filter(relativeFile))] }
      },
    }
  }
  if (name === 'folder_read' && only('path') && relativeFile(path) && readFile) {
    return {
      title: t('读取本机文件', 'Read a local file'),
      detail: t('仅打开授权目录中的这个文本文件', 'Open only this text file in the chosen folder') + '\n' + path,
      folder: true,
      read: async () => ({ kind: 'file', text: await readFile(path) }),
    }
  }
}

type Choice = { id: string; text: string; label?: string }
type Preview = { choices: Choice[]; text: string; empty?: string }

export function preview(reading: Reading, selected: string[]): Preview {
  let choices: Choice[]
  let empty: string
  switch (reading.kind) {
    case 'generated':
      return { choices: [], text: reading.preview }
    case 'file':
      return { choices: [], text: reading.text, empty: t('文件为空。', 'The file is empty.') }
    case 'busy': {
      const format = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'medium' })
      const display = (value: string) => value.includes('T') ? format.format(new Date(value)) : value
      const lines = reading.times.map(({ start, end }) => display(start) + ' – ' + display(end))
      return { choices: [], text: lines.join('\n') || t('没有忙碌时段。', 'No busy periods.') }
    }
    case 'notes':
      choices = reading.notes
      empty = t('没有匹配的本机备注。', 'No matching notes on this device.')
      break
    case 'files':
      choices = reading.paths.map(path => ({ id: path, text: path }))
      empty = t('目录中没有可读的文件。', 'No readable files in this folder.')
      break
    case 'health': {
      const fields = [
        ['steps', t('步数', 'Steps'), ''],
        ['distanceMeters', t('距离', 'Distance'), t(' 米', ' m')],
        ['sleepMinutes', t('睡眠', 'Sleep'), t(' 分钟', ' min')],
      ] as const
      choices = fields.flatMap(([id, label, unit]) => {
        const value = reading.health[id]
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return []
        return [{ id, label, text: label + ' ' + value.toLocaleString(getLocale()) + unit }]
      })
      empty = t('今天暂无可读记录，请检查健康权限。', 'No records available today. Check health permissions.')
      break
    }
  }
  const text = choices.filter(item => selected.includes(item.id)).map(item => item.text).join('\n')
  return { choices, text, empty }
}
