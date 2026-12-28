export type Note = { id: string; text: string }

const storeName = 'notes'

function openNotes() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('value-brand-device-notes', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

export async function readNotes(storageKey: string, update?: (notes: Note[]) => Note[]) {
  if (!storageKey) throw new Error('Missing device account')
  const database = await openNotes()
  try {
    return await new Promise<Note[]>((resolve, reject) => {
      const transaction = database.transaction(storeName, update ? 'readwrite' : 'readonly')
      const store = transaction.objectStore(storeName)
      const request = store.get(storageKey)
      let notes: Note[]
      transaction.onabort = () => reject(transaction.error)
      transaction.oncomplete = () => resolve(notes)
      request.onsuccess = () => {
        notes = request.result ?? []
        if (!update) return
        try {
          notes = update(notes)
          store.put(notes, storageKey)
        } catch (error) {
          transaction.abort()
          reject(error)
        }
      }
    })
  } finally {
    database.close()
  }
}

export function changeNote(storageKey: string, previous: Note | undefined, text?: string) {
  return readNotes(storageKey, notes => {
    if (!previous && text) {
      const id = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
      return [{ id, text }, ...notes]
    }
    const current = notes.find(note => note.id === previous?.id)
    if (!current || current.text !== previous?.text) throw new Error('Stale device note')
    if (text === undefined) return notes.filter(note => note !== current)
    return notes.map(note => note === current ? { ...note, text } : note)
  })
}
