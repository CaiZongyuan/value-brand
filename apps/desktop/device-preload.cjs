// Registered as a separate sandboxed frame preload by installDeviceBridge.
function exposeDeviceBridge({ contextBridge, ipcRenderer } = require('electron')) {
  contextBridge.exposeInMainWorld('vivianDevice', {
    command: (key, command) => ipcRenderer.invoke('device:command', key, command),
    fetch: (key, input) => ipcRenderer.invoke('device:fetch', key, input),
    cancelFetch: key => ipcRenderer.invoke('device:cancel-fetch', key),
    onEvent(key, callback) {
      const listener = (_event, attempt, message) => {
        if (attempt === key) callback(message)
      }
      ipcRenderer.on('device:event', listener)
      return () => { ipcRenderer.removeListener('device:event', listener) }
    },
    chooseFolder: () => ipcRenderer.invoke('device:choose-folder'),
    forgetFolder: () => ipcRenderer.invoke('device:forget-folder'),
    listFolder: () => ipcRenderer.invoke('device:list-folder'),
    readFile: path => ipcRenderer.invoke('device:read-file', path),
  })
}

if (process.isMainFrame) exposeDeviceBridge()
if (typeof module !== 'undefined') module.exports = { exposeDeviceBridge }
