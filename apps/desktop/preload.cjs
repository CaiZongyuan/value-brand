const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('vivianMicrophone', {
    begin: () => navigator.userActivation.isActive && ipcRenderer.sendSync('host:record-voice'),
  })
  contextBridge.exposeInMainWorld('vivianUpdates', {
    update: (action, enabled) => ipcRenderer.invoke('host:update', action, enabled),
    onChange(callback) {
      const listener = () => callback()
      ipcRenderer.on('host:update-changed', listener)
      return () => ipcRenderer.removeListener('host:update-changed', listener)
    },
  })
  contextBridge.exposeInMainWorld('valueBrand', {
    defaultServerUrl: ipcRenderer.sendSync('host:config'),
    platform: process.platform,
    setDarkIcon: dark => ipcRenderer.send('host:dark-icon', dark),
    updateAppearance: appearance => ipcRenderer.send('host:appearance', appearance),
    readSession: () => ipcRenderer.invoke('host:read-session'),
    saveSession: value => ipcRenderer.invoke('host:save-session', value),
    showNotification: (roomId, locale) => ipcRenderer.invoke('host:notify', { roomId, locale }),
    onNotification: openRoom => {
      const listener = (_event, roomId) => openRoom(roomId)
      ipcRenderer.on('host:open-room', listener)
      return () => ipcRenderer.removeListener('host:open-room', listener)
    },
  })
}
