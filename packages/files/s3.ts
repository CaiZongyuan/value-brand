import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { type ByteRange, type ObjectInfo, failure } from './storage.ts'

type Settings = {
  endpoint: string
  bucket: string
  region: string
  credentials: { accessKeyId: string; secretAccessKey: string }
}

export function connect({ bucket, ...settings }: Settings) {
  const client = new S3Client({
    ...settings, forcePathStyle: true, maxAttempts: 2,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 30000, throwOnRequestTimeout: true },
    // R2 and RustFS differ in support for the SDK's optional trailing checksum headers.
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  })
  const object = (id: string) => ({ Bucket: bucket, Key: 'attachments/' + id })
  return {
    async put(file: ObjectInfo, data: Buffer, abortSignal: AbortSignal) {
      await client.send(new PutObjectCommand({
        ...object(file.id), Body: data, ContentLength: data.length, Metadata: { sha256: file.digest },
        ContentType: 'application/octet-stream', CacheControl: 'private, no-store',
      }), { abortSignal })
    },
    async get(file: ObjectInfo, abortSignal: AbortSignal, range?: ByteRange) {
      const slice = range && `${range.start}-${range.end}`
      const result = await client.send(new GetObjectCommand({
        ...object(file.id), Range: slice && 'bytes=' + slice,
      }), { abortSignal })
      const length = range ? range.end - range.start + 1 : file.size
      if (!result.Body || result.ContentLength !== length || result.Metadata?.sha256 !== file.digest
        || (range && result.ContentRange !== `bytes ${slice}/${file.size}`)) {
        if (result.Body && 'destroy' in result.Body) result.Body.destroy()
        throw failure()
      }
      return Buffer.from(await result.Body.transformToByteArray())
    },
    async head(file: ObjectInfo, abortSignal: AbortSignal) {
      const result = await client.send(new HeadObjectCommand(object(file.id)), { abortSignal })
      if (result.ContentLength !== file.size || result.Metadata?.sha256 !== file.digest) throw failure()
    },
    async remove(id: string, abortSignal: AbortSignal) {
      await client.send(new DeleteObjectCommand(object(id)), { abortSignal })
    },
    close: () => client.destroy(),
  }
}
