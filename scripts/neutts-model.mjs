import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// CaiZongyuan/neutts-zh-lab v1.0.0. The original Mini 1 decoder and voice encoder are reused.
const base = 'https://huggingface.co/RickC1999/neutts-zh-experiments/resolve/1f3927f14d5dae9616fdb732064d8d97e003c121/'
const files = {
  'neutts-backbone-q8_0.gguf': '518f43ae5dafd2a5b2cc0ecba40d364ff6bfc1c12bd587309d624ee716961a98',
  'MODIFICATIONS.md': 'ee929ce6a5e779188a04d3fa505eeba280d803950bdb9c485e01d2ea96e0fd39',
  'model.json': '4c0498a7e4e83a781898bc0af440c2a6a15916e6c8e63e9bce6a759460e2c920',
}
const decoder = 'neutts-decoder-q8_0.gguf'
const stockFiles = {
  [decoder]: '3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d',
  'neutts-voice-encoder-q8_0.gguf': '716fae94ff76eabd4dca162e6b07f37f4c8b020478bf67ee84dc0b7f9a7a4f08',
}

function valid(file, digest) {
  return existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex') === digest
}

export function stageMandarin(cache, destination = cache) {
  if (!valid(join(destination, decoder), stockFiles[decoder])) throw new Error('Expected the pinned Mini 1 Q8 decoder')
  mkdirSync(cache, { recursive: true })
  for (const [name, digest] of Object.entries(files)) {
    const file = join(cache, name)
    if (!valid(file, digest)) {
      const temp = file + '.' + randomUUID()
      try {
        execFileSync('curl', ['-fsSL', '--retry', '3', '--max-time', '180', '--output', temp, base + name])
        if (!valid(temp, digest)) throw new Error('Unexpected plain750 asset: ' + name)
        renameSync(temp, file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    if (destination !== cache) copyFileSync(file, join(destination, name))
  }
}

// Prepare a dedicated model directory for the local Python speech host.
if (import.meta.main) {
  const [, , stock, destination] = process.argv
  mkdirSync(destination, { recursive: true })
  for (const [name, digest] of Object.entries(stockFiles)) {
    const target = join(destination, name)
    if (valid(target, digest)) continue
    const source = join(stock, name)
    if (!valid(source, digest)) throw new Error('Unexpected stock model: ' + name)
    copyFileSync(source, target)
  }
  stageMandarin(destination)
}
