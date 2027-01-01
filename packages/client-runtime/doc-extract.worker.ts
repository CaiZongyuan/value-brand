import {
  DocumentExtractError,
  extractDocumentDirectly,
  type DocExtractWorkerRequest,
  type DocExtractWorkerResponse,
} from './doc-extract'

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<DocExtractWorkerRequest>) => void) | null
  postMessage(message: DocExtractWorkerResponse): void
}

const workerSelf = globalThis as unknown as WorkerScopeLike

workerSelf.onmessage = async (event: MessageEvent<DocExtractWorkerRequest>) => {
  const req = event.data
  if (!req || req.type !== 'extract') return

  try {
    const bytes = new Uint8Array(req.bytes)
    const result = await extractDocumentDirectly(bytes, req.filename, req.mime, {
      ...req.options,
      useWorker: false,
    })
    workerSelf.postMessage({
      id: req.id,
      type: 'result',
      result,
    })
  } catch (error) {
    if (error instanceof DocumentExtractError) {
      workerSelf.postMessage({
        id: req.id,
        type: 'error',
        code: error.code,
        message: error.message,
      })
      return
    }
    workerSelf.postMessage({
      id: req.id,
      type: 'error',
      code: 'CORRUPT_DOCUMENT',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
