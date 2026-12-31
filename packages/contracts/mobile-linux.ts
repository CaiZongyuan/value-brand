import { z } from 'zod'

export const linuxToolNames = ['linux_shell', 'linux_python'] as const
export type LinuxTool = typeof linuxToolNames[number]
export function isLinuxTool(name: string): name is LinuxTool {
  return name === 'linux_shell' || name === 'linux_python'
}

const input = z.string().max(16384).refine(value => !value.includes('\0') && new TextEncoder().encode(value).length <= 16384)
export const linuxToolDefinitions = {
  linux_shell: ['在本机 Alpine Shell 对本次输入的文本做一次离线处理。仅支持列出的操作，逐次由本人确认。', z.strictObject({
    operation: z.enum(['wc -l', 'wc -w', 'wc -c', 'sort', 'sort -u', 'uniq', 'head', 'tail']), input,
  })],
  linux_python: ['在本机 Python 对本次输入的空格或换行分隔的数字做一次统计，最多 512 个，逐次由本人确认。', z.strictObject({
    operation: z.enum(['sum', 'min', 'max', 'mean', 'sorted']),
    input: input.refine(value => {
      const numbers = value.trim().split(/\s+/)
      return numbers.length <= 512 && numbers.every(number => /^[-+]?[0-9]{1,15}(\.[0-9]{1,12})?$/.test(number))
    }),
  })],
} as const

export type LinuxStatus = {
  packaged: boolean
  enabled: boolean
  reason: 'not_packaged' | 'unsupported_abi' | 'missing_runtime' | 'distribution' | 'disabled' |
    'low_storage' | 'probe_failed' | 'unavailable' | 'busy' | 'ready'
  availableBytes: number
  requiredBytes: number
  shell: boolean
  python: boolean
  install: false
}

export function linuxToolsFor(status: LinuxStatus): LinuxTool[] {
  if (status.packaged !== true || status.enabled !== true || status.reason !== 'ready' ||
      !Number.isSafeInteger(status.requiredBytes) || status.requiredBytes <= 0 ||
      !Number.isSafeInteger(status.availableBytes) || status.availableBytes < status.requiredBytes) return []
  const tools: LinuxTool[] = []
  if (status.shell === true) tools.push('linux_shell')
  if (status.python === true) tools.push('linux_python')
  return tools
}
