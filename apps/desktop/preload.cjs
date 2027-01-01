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
    delegateSql: request => ipcRenderer.invoke('device:delegate-sql', request),
    showNotification: (roomId, locale) => ipcRenderer.invoke('host:notify', { roomId, locale }),
    onNotification: openRoom => {
      const listener = (_event, roomId) => openRoom(roomId)
      ipcRenderer.on('host:open-room', listener)
      return () => ipcRenderer.removeListener('host:open-room', listener)
    },
  })
  contextBridge.exposeInMainWorld('fiolyAppData', {
    putRelease: payload => ipcRenderer.invoke('app-data:put-release', payload),
    getRelease: releaseId => ipcRenderer.invoke('app-data:get-release', { releaseId }),
    putInstallation: payload => ipcRenderer.invoke('app-data:put-installation', payload),
    getInstallation: (partitionKey, installationId) =>
      ipcRenderer.invoke('app-data:get-installation', { partitionKey, installationId }),
    listInstallations: (partitionKey, options) =>
      ipcRenderer.invoke('app-data:list-installations', { partitionKey, ...options }),
    deleteInstallation: (partitionKey, installationId) =>
      ipcRenderer.invoke('app-data:delete-installation', { partitionKey, installationId }),
    getRecord: (partitionKey, installationId, collection, recordKey, options) =>
      ipcRenderer.invoke('app-data:get-record', { partitionKey, installationId, collection, recordKey, ...options }),
    putRecord: payload => ipcRenderer.invoke('app-data:put-record', payload),
    deleteRecord: payload => ipcRenderer.invoke('app-data:delete-record', payload),
    listRecords: (partitionKey, installationId, collection, options) =>
      ipcRenderer.invoke('app-data:list-records', { partitionKey, installationId, collection, ...options }),
    batchWrite: payload => ipcRenderer.invoke('app-data:batch-write', payload),
    listChanges: (partitionKey, options) =>
      ipcRenderer.invoke('app-data:list-changes', { partitionKey, ...options }),
    enqueueOutbox: payload => ipcRenderer.invoke('app-data:enqueue-outbox', payload),
    peekOutbox: (partitionKey, options) =>
      ipcRenderer.invoke('app-data:peek-outbox', { partitionKey, ...options }),
    ackOutbox: (partitionKey, outboxIds) =>
      ipcRenderer.invoke('app-data:ack-outbox', { partitionKey, outboxIds }),
    failOutbox: (partitionKey, outboxId, error) =>
      ipcRenderer.invoke('app-data:fail-outbox', { partitionKey, outboxId, error }),
    getPartition: partitionKey => ipcRenderer.invoke('app-data:get-partition', { partitionKey }),
    stashRevoked: (partitionKey, reason) => ipcRenderer.invoke('app-data:stash-revoked', { partitionKey, reason }),
    restorePartition: partitionKey => ipcRenderer.invoke('app-data:restore-partition', { partitionKey }),
    wipeDeleted: partitionKey => ipcRenderer.invoke('app-data:wipe-deleted', { partitionKey }),
    filesList: (partitionKey, installationId, options) =>
      ipcRenderer.invoke('app-data:files-list', { partitionKey, installationId, ...options }),
    filesRead: (partitionKey, installationId, path, options) =>
      ipcRenderer.invoke('app-data:files-read', { partitionKey, installationId, path, ...options }),
    filesWrite: payload => ipcRenderer.invoke('app-data:files-write', payload),
    filesRemove: (partitionKey, installationId, path) =>
      ipcRenderer.invoke('app-data:files-remove', { partitionKey, installationId, path }),
    filesStat: (partitionKey, installationId, path) =>
      ipcRenderer.invoke('app-data:files-stat', { partitionKey, installationId, path }),
  })
  contextBridge.exposeInMainWorld('fiolyAppBuilder', {
    build: request => ipcRenderer.invoke('app-builder:build', request),
  })
  contextBridge.exposeInMainWorld('fiolyApproval', {
    getPublicKey: () => ipcRenderer.invoke('approval:get-public-key'),
    confirmIsolated: request => ipcRenderer.invoke('approval:confirm-isolated', request),
  })
  contextBridge.exposeInMainWorld('fiolySpeech', {
    status: () => ipcRenderer.invoke('speech:status'),
    synthesizeLocal: request => ipcRenderer.invoke('speech:synthesize-local', request),
  })
}
