import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Button } from '../ui/controls'
import { t } from '../ui/i18n'
import { FileText } from '../ui/icons'
import type { DeviceDataProps } from './index'

type Folder = { storageKey: string; name: string }
type Access = { folder?: Folder; pending?: boolean; failedFor?: string }

// The actual grant lives in the desktop host. Keep only its display name for this session.
let access: Access = {}
const listeners = new Set<() => void>()

function publish(next: Access) {
  access = next
  for (const update of listeners) update()
}

function subscribe(update: () => void) {
  listeners.add(update)
  return () => listeners.delete(update)
}

export function currentFolder(storageKey: string) {
  return access.folder?.storageKey === storageKey ? access.folder : undefined
}

export function useFolder(storageKey: string) {
  const { folder, pending, failedFor } = useSyncExternalStore(subscribe, () => access, () => access)
  return { folder: folder?.storageKey === storageKey ? folder : undefined, pending, failed: failedFor === storageKey }
}

export function FolderAccess({ storageKey, adapters }: DeviceDataProps) {
  const { folder, pending, failed } = useFolder(storageKey)
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [storageKey])

  async function change() {
    const { chooseFolder, forgetFolder } = adapters
    if (!chooseFolder || !forgetFolder) return
    if (access.pending || document.hidden || !storageKey || currentFolder(storageKey) !== folder) return
    publish({ pending: true })
    try {
      if (folder) {
        await forgetFolder()
        publish({})
      } else {
        const name = await chooseFolder()
        if (name && (!active.current || document.hidden)) {
          await forgetFolder()
          publish({})
          return
        }
        publish(name ? { folder: { storageKey, name } } : {})
      }
    } catch {
      publish({ folder, failedFor: storageKey })
    }
  }

  const action = folder ? t('解除授权', 'Revoke access') : t('选择目录', 'Choose folder')
  return <section className="device-data" data-agent-hidden="" data-agent-secret="">
    <h3><FileText aria-hidden="true" />{t('授权目录', 'Authorized folder')}</h3>
    {folder ? <p className="device-text" dir="auto">{folder.name}</p> :
      <p className="vb-muted">{t('仅允许读取所选目录中的文本文件。', 'Only text files in the chosen folder can be read.')}</p>}
    {failed && <p role="alert" className="vb-error">{t('无法更改目录授权，请重试。', 'Could not change folder access. Try again.')}</p>}
    <Button onClick={change} disabled={pending || !storageKey} data-agent-confirm={action}>{action}</Button>
  </section>
}
