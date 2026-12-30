import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue } from '@ui-sdk/react/progress'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { useContext, useState } from 'react'
import type { UpdateStatus } from '../contracts/updates'
import { clientProduct } from '../../products/client'
import { Button, Modal } from '../ui/controls'
import { UpdateContext, UpdateProvider } from './status'
import { t, useLocale } from '../ui/i18n'
import './updates.css'

function description(status: UpdateStatus, mobile: boolean) {
  const version = status.version || ''
  switch (status.phase) {
    case 'checking': return t('正在检查更新…', 'Checking for updates…')
    case 'current': return status.message === 'no-release'
      ? t('当前通道暂无发布版本', 'No releases on this channel yet.')
      : t('已是最新版本', 'You’re up to date.')
    case 'available': return t('发现新版本 ' + version, 'Version ' + version + ' is available.')
    case 'ready': return status.message === 'permission'
      ? t('请允许此应用安装更新，然后重试。', 'Allow this app to install updates, then try again.')
      : t('版本 ' + version + ' 已下载', 'Version ' + version + ' is ready to install.')
    case 'installing':
      if (!mobile) return t('正在重启并安装…', 'Restarting to install…')
      return status.message === 'settings'
        ? t('允许安装后将自动打开系统安装器', 'Allow installation to continue to the system installer.')
        : t('请在系统安装器中继续', 'Continue in the system installer.')
    case 'unsupported': return t('此版本不支持应用内更新', 'In-app updates are unavailable in this build.')
    case 'error':
      switch (status.message) {
        case 'verification': return t('更新验证失败，请重新检查', 'Update verification failed. Check again.')
        case 'download': return t('下载失败，请检查网络和可用空间', 'Download failed. Check your connection and storage.')
        case 'install': return t('安装未完成，请重试', 'Installation didn’t finish. Try again.')
        case 'unchanged': return t('系统未切换到目标版本，请重新检查更新。', 'The installed version did not change. Check for updates again.')
        case 'network': return t('无法连接到发布服务，请检查网络', 'Can’t reach the release server. Check your connection.')
        default: return t('更新失败，请重试', 'Update failed. Please retry.')
      }
  }
}

function InstallUpdate({ mobile, version, install }: { mobile: boolean; version?: string; install: () => void }) {
  if (mobile) return <Button variant="primary" onClick={install}
    data-agent-confirm={t('打开系统安装器安装 ', 'Open the system installer for ') + version}>
    {t('安装更新', 'Install update')}
  </Button>
  const label = t('重启并安装', 'Restart and install')
  const detail = clientProduct.name + t(' 将关闭并重启，请先保存手头的工作。', ' will close and restart. Save your work first.')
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
            {t('立即重启', 'Restart now')}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function UpdateNotice() {
  useLocale()
  const updates = useContext(UpdateContext)
  const [open, setOpen] = useState(false)
  const [later, setLater] = useState(() => localStorage.getItem('vb-update-later'))
  const status = updates?.status
  if (!updates?.host) return null
  if (open) return (
    <Modal title={t('软件更新', 'Software updates')} onClose={() => setOpen(false)}>
      <UpdatePanel inDialog />
    </Modal>
  )
  if (!status?.version || status.version === later || !['available', 'downloading', 'ready'].includes(status.phase)) {
    return null
  }
  const version = status.version
  function dismiss() {
    setLater(version)
    try {
      localStorage.setItem('vb-update-later', version)
    } catch {
      // A full device can still dismiss this version for the current session.
    }
  }
  return (
    <aside className="vb-update-notice" aria-label={t('软件更新', 'Software updates')}>
      <span role="status">{status.phase === 'ready' ? description(status, updates.mobile)
        : t('发现新版本 ' + version, 'Version ' + version + ' is available.')}</span>
      <div className="vb-update-buttons">
        <Button variant="ghost" onClick={dismiss}>{t('稍后', 'Later')}</Button>
        <Button variant="primary" onClick={() => { dismiss(); setOpen(true) }}>
          {t('查看更新', 'View update')}
        </Button>
      </div>
    </aside>
  )
}

export function UpdateSettings() {
  const updates = useContext(UpdateContext)
  return updates ? <UpdatePanel /> : <UpdateProvider><UpdatePanel /></UpdateProvider>
}

function UpdatePanel({ inDialog = false }: { inDialog?: boolean }) {
  useLocale()
  const updates = useContext(UpdateContext)
  if (!updates?.host) return null
  const { mobile, status, failed, pending, busy, run } = updates
  const phase = status?.phase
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
        {!inDialog && <h3>{title}</h3>}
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
          <Button disabled={pending} onClick={() => run('check')}>
            {phase === 'error' && !retryDownload ? t('重试', 'Retry') : t('检查更新', 'Check for updates')}
          </Button>
          {(phase === 'available' || retryDownload) && <Button variant="primary" disabled={pending} onClick={() => run('download')}>
            {retryDownload ? t('重新下载', 'Retry download') : t('立即下载', 'Download now')}
          </Button>}
          {phase === 'ready' && <InstallUpdate mobile={mobile} version={status.version} install={() => void run('install')} />}
        </div>
      )}
    </section>
  )
}
