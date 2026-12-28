import { Capacitor, registerPlugin } from '@capacitor/core'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue } from '@ui-sdk/react/progress'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { UpdateAction, UpdateHost, UpdateStatus } from '../contracts/updates'
import { Button } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import './updates.css'

declare global {
  interface Window { vivianUpdates?: UpdateHost }
}

interface AndroidUpdates {
  update(options: { action: UpdateAction; enabled?: boolean }): Promise<UpdateStatus>
}

let plugin: AndroidUpdates | undefined
const android: UpdateHost = {
  update(action, enabled) {
    plugin ??= registerPlugin<AndroidUpdates>('VivianUpdates')
    return plugin.update(enabled === undefined ? { action } : { action, enabled })
  },
}

function description(status: UpdateStatus, mobile: boolean) {
  const version = status.version || ''
  switch (status.phase) {
    case 'checking': return t('正在检查更新…', 'Checking for updates…')
    case 'current': return status.message === 'no-release'
      ? t('当前通道暂无发布版本', 'No releases on this channel yet.')
      : t('已是最新版本', 'You’re up to date.')
    case 'available': return t('发现新版本 ' + version, 'Version ' + version + ' is available.')
    case 'ready': return t('版本 ' + version + ' 已下载', 'Version ' + version + ' is ready to install.')
    case 'installing': return mobile
      ? t('请在系统安装器中继续', 'Continue in the system installer.')
      : t('正在重启并安装…', 'Restarting to install…')
    case 'unsupported': return t('此版本不支持应用内更新', 'In-app updates are unavailable in this build.')
    case 'error':
      switch (status.message) {
        case 'verification': return t('更新验证失败，请重新检查', 'Update verification failed. Check again.')
        case 'download': return t('下载失败，请检查网络和可用空间', 'Download failed. Check your connection and storage.')
        case 'install': return t('安装未完成，请重试', 'Installation didn’t finish. Try again.')
        case 'network': return t('无法连接到发布服务，请检查网络', 'Can’t reach the release server. Check your connection.')
        default: return t('更新失败，请重试', 'Update failed. Please retry.')
      }
  }
}

function InstallUpdate({ mobile, version, install }: { mobile: boolean; version?: string; install: () => void }) {
  const label = mobile ? t('安装更新', 'Install update') : t('重启并安装', 'Restart and install')
  const detail = mobile
    ? t('将在系统安装器中打开更新包，请按提示完成安装。', 'Follow the prompts in the system installer to finish updating.')
    : t('Vivian 将关闭并重启，请先保存手头的工作。', 'Vivian will close and restart. Save your work first.')
  return (
    <AlertDialog onOpenChange={(open, details) => {
      if (!open && details.returnValue === 'confirm') install()
    }}>
      <AlertDialogTrigger data-ui-button="primary">{label}</AlertDialogTrigger>
      <AlertDialogBackdrop />
      <AlertDialogContent className="vb-update-confirm">
        <AlertDialogTitle>{label} {version}{t('？', '?')}</AlertDialogTitle>
        <AlertDialogDescription>{detail}</AlertDialogDescription>
        <div className="vb-actions">
          <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
          <AlertDialogClose data-ui-button="primary" value="confirm" data-agent-confirm={detail}>
            {mobile ? t('打开安装器', 'Open installer') : t('立即重启', 'Restart now')}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function UpdateSettings() {
  useLocale()
  const desktop = typeof window !== 'undefined' && window.vivianUpdates
  const host = desktop || (Capacitor.getPlatform() === 'android' ? android : undefined)
  const [status, setStatus] = useState<UpdateStatus>()
  const [failed, setFailed] = useState<UpdateAction>()
  const [pending, setPending] = useState(false)
  const request = useRef(0)
  const run = useCallback(async (action: UpdateAction, enabled?: boolean) => {
    if (!host) return
    const id = ++request.current
    setPending(action !== 'status')
    try {
      const next = await host.update(action, enabled)
      if (request.current !== id) return
      setStatus({ ...next })
      setFailed(undefined)
    } catch {
      if (request.current === id) setFailed(action)
    } finally {
      if (request.current === id) setPending(false)
    }
  }, [host])

  useEffect(() => {
    if (!host) return
    function refresh() {
      if (!document.hidden) void run('status')
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      request.current++
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [host, run])

  const phase = status?.phase
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing'
  useEffect(() => {
    if (!busy || pending || failed || document.hidden) return
    const timer = setTimeout(() => {
      if (!document.hidden) void run('status')
    }, 1500)
    return () => clearTimeout(timer)
  }, [busy, pending, failed, status, run])

  useEffect(() => {
    if (!desktop || phase !== 'idle') return
    // The profile may already be open when the desktop's delayed startup check runs.
    const timer = setTimeout(() => {
      if (!document.hidden) void run('status')
    }, 35_000)
    return () => clearTimeout(timer)
  }, [desktop, phase, run])

  if (!host) return null
  const mobile = host === android
  const title = t('软件更新', 'Software updates')
  const automatic = t('自动下载更新', 'Download updates automatically')
  const retryDownload = !mobile && phase === 'error' && status?.message === 'download' && Boolean(status.version)
  const message = failed === 'automatic'
    ? t('无法保存自动下载设置', 'Couldn’t save the download setting.')
    : failed ? t('无法读取更新状态，请重试', 'Can’t read update status. Please retry.')
      : status && description(status, mobile)
  return (
    <section className="vb-updates" aria-label={title}>
      <div className="vb-update-row">
        <h3>{title}</h3>
        {status?.current && <span>{t('已安装 ', 'Installed ')}{status.current}</span>}
      </div>
      {message && <div role="status" className={failed || phase === 'error' ? 'vb-error' : 'vb-muted'}>{message}</div>}
      {status?.phase === 'downloading' && <Progress value={status.percent}>
        <div className="vb-update-row">
          <ProgressLabel>{t('正在下载 ', 'Downloading ')}{status.version}</ProgressLabel>
          <ProgressValue />
        </div>
        <ProgressTrack><ProgressIndicator /></ProgressTrack>
      </Progress>}
      {status?.notes && <p className="vb-update-notes">{status.notes}</p>}
      {status && phase !== 'unsupported' && <label className="vb-update-row">
        {automatic}
        <Switch aria-label={automatic} checked={status.autoDownload} disabled={pending || phase === 'installing'}
          onCheckedChange={enabled => void run('automatic', enabled)}>
          <SwitchThumb />
        </Switch>
      </label>}
      {failed && <Button disabled={pending} onClick={() => failed === 'automatic'
        ? run('automatic', !status?.autoDownload) : run('status')}>
        {t('重试', 'Retry')}
      </Button>}
      {!failed && status && !busy && phase !== 'unsupported' && (
        <div className="vb-update-buttons">
          {(!mobile || phase !== 'ready') && <Button disabled={pending} onClick={() => run('check')}>
            {phase === 'error' && !retryDownload ? t('重试', 'Retry') : t('检查更新', 'Check for updates')}
          </Button>}
          {(phase === 'available' || retryDownload) && <Button variant="primary" disabled={pending} onClick={() => run('download')}>
            {retryDownload ? t('重新下载', 'Retry download') : t('立即下载', 'Download now')}
          </Button>}
          {phase === 'ready' && <InstallUpdate mobile={mobile} version={status.version} install={() => void run('install')} />}
        </div>
      )}
    </section>
  )
}
