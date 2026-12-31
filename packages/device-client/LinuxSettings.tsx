import { useEffect, useRef, useState } from 'react'
import { linuxToolsFor, type LinuxStatus, type LinuxTool } from '../contracts/mobile-linux'
import { Button } from '../ui/controls'
import { t } from '../ui/i18n'
import { changeLinux, linuxStatus, stopLinux } from './LinuxClient'
import './LinuxSettings.css'

function summary(state: LinuxStatus) {
  switch (state.reason) {
    case 'not_packaged': return t('此版本未包含 Linux 环境。', 'This build does not include Linux.')
    case 'unsupported_abi': return t('此设备的处理器暂不支持。', 'Unsupported processor on this device.')
    case 'distribution': return t('此版本的 iSH 尚未开放运行。', 'iSH execution is unavailable in this build.')
    case 'missing_runtime': return t('缺少运行环境或加载器。', 'Missing runtime or loader.')
    case 'low_storage': return t('可用空间不足。', 'Not enough free space.')
    case 'busy': return t('本机正在处理 Linux 任务。', 'A Linux task is running.')
    case 'disabled': return t('未启用', 'Off')
    case 'probe_failed': return t('启动检查失败，已清除环境。', 'Startup check failed. The environment was removed.')
    case 'ready': {
      const tools = linuxToolsFor(state).map(tool => tool === 'linux_shell' ? 'Shell' : 'Python')
      if (!tools.length) return t('本机工具暂不可用。', 'Local tools unavailable.')
      return tools.join(' · ') + t(' 可用，依赖安装未开放。', ' available. Package installation is unavailable.')
    }
    default: return t('暂时无法检查，请重试。', 'Unable to check. Try again.')
  }
}

export function LinuxSettings({ storageKey, onChange }: {
  storageKey: string
  onChange: (tools: LinuxTool[]) => void
}) {
  const [state, setState] = useState<LinuxStatus>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const version = useRef(0)
  useEffect(() => {
    const id = ++version.current
    setState(undefined)
    setError(false)
    setPending(false)
    void linuxStatus(storageKey).then(value => {
      if (version.current === id) setState(value)
    })
    return () => { version.current++ }
  }, [storageKey])

  async function update(action: 'enable' | 'disable' | 'check') {
    const id = ++version.current
    setError(false)
    setPending(true)
    try {
      const next = action === 'check' ? await linuxStatus(storageKey) : await changeLinux(storageKey, action === 'enable')
      if (version.current === id) setState(next)
      onChange(linuxToolsFor(next))
    } catch {
      if (version.current === id) setError(true)
    } finally {
      if (version.current === id) setPending(false)
    }
  }

  const canEnable = state && ['disabled', 'probe_failed'].includes(state.reason)
  const space = state && state.requiredBytes > 0
  const mb = (bytes: number) => Math.ceil(bytes / 1048576)
  return (
    <section className="vb-device-options vb-linux" aria-label={t('本机 Linux', 'Local Linux')}>
      <strong>{t('本机 Linux', 'Local Linux')}</strong>
      <p aria-live="polite">{error ? t('操作失败，请重新检查。', 'Operation failed. Check again.') :
        state ? summary(state) : t('正在检查…', 'Checking…')}</p>
      {space && <small>
        {t('需要 ', 'Requires ')}{mb(state.requiredBytes)} MiB · {t('可用 ', 'Free ')}{Math.floor(state.availableBytes / 1048576)} MiB
      </small>}
      {(canEnable || state?.enabled || space) && <small>{t(
        '仅处理逐次确认的文本或数字。临时文件用后清除。停用会停止任务并删除运行环境。',
        'Only text or numbers approved for each run are used. Temporary files are cleared afterwards. Disabling stops tasks and removes Linux.',
      )}</small>}
      <div className="vb-actions">
        {canEnable && <Button variant="primary" disabled={pending} data-agent-confirm={t('启用本机 Linux', 'Enable local Linux')}
          onClick={() => update('enable')}>{t('启用 Linux', 'Enable Linux')}</Button>}
        {(pending || state?.enabled || state?.reason === 'busy') && <Button
          onClick={() => stopLinux(storageKey).catch(() => setError(true))}>{t('停止任务', 'Stop task')}</Button>}
        {state?.enabled && <Button disabled={pending} data-agent-confirm={t('停止任务并删除 Linux 环境', 'Stop tasks and remove Linux')}
          onClick={() => update('disable')}>{t('停用并释放空间', 'Disable and free space')}</Button>}
        {(error || state && ['unavailable', 'low_storage', 'busy'].includes(state.reason)) &&
          <Button disabled={pending} onClick={() => update('check')}>{t('重新检查', 'Check again')}</Button>}
      </div>
    </section>
  )
}
