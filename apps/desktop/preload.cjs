const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('valueBrand', {
    defaultServerUrl: ipcRenderer.sendSync('host:config'),
    readSession: () => ipcRenderer.invoke('host:read-session'),
    saveSession: value => ipcRenderer.invoke('host:save-session', value),
    showNotification: roomId => ipcRenderer.invoke('host:notify', roomId),
    onNotification: openRoom => {
      const listener = (_event, roomId) => openRoom(roomId)
      ipcRenderer.on('host:open-room', listener)
      return () => ipcRenderer.removeListener('host:open-room', listener)
    },
  })
}
