import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { crc32 } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function verifyPngBuffer(buffer, label) {
  assert(buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE), `${label}: invalid PNG signature`)
  assert.equal(buffer.toString('ascii', 12, 16), 'IHDR', `${label}: missing IHDR chunk`)
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  assert(width > 0 && height > 0, `${label}: invalid PNG dimensions ${width}x${height}`)

  let pos = 8
  let sawEnd = false
  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const end = pos + 12 + length
    assert(end <= buffer.length, `${label}: truncated ${type} chunk`)
    const expectedCrc = buffer.readUInt32BE(pos + 8 + length)
    const actualCrc = crc32(buffer.subarray(pos + 4, pos + 8 + length)) >>> 0
    assert.equal(actualCrc, expectedCrc, `${label}: bad CRC in ${type} chunk`)
    if (type === 'pHYs' && length === 9) {
      const x = buffer.readUInt32BE(pos + 8)
      const y = buffer.readUInt32BE(pos + 12)
      assert(x > 0 && y > 0, `${label}: invalid zero-dimension pHYs chunk (${x}x${y}) breaks Windows icon loaders`)
    }
    if (type === 'IEND') sawEnd = true
    pos = end
  }
  assert(sawEnd && pos === buffer.length, `${label}: incomplete PNG stream`)
  return { width, height }
}

export function verifyWindowsIcoBuffer(buffer, label) {
  assert(buffer.length >= 22, `${label}: ICO file is too small`)
  assert.equal(buffer.readUInt16LE(0), 0, `${label}: invalid ICO reserved field`)
  assert.equal(buffer.readUInt16LE(2), 1, `${label}: expected ICO resource type 1`)
  const count = buffer.readUInt16LE(4)
  assert(count >= 1, `${label}: ICO contains no icon entries`)
  assert(buffer.length >= 6 + count * 16, `${label}: truncated ICO directory`)

  const images = []
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16
    const width = buffer[entryOffset] || 256
    const height = buffer[entryOffset + 1] || 256
    const bytes = buffer.readUInt32LE(entryOffset + 8)
    const imageOffset = buffer.readUInt32LE(entryOffset + 12)
    assert(bytes > 0 && imageOffset >= 6 + count * 16 && imageOffset + bytes <= buffer.length,
      `${label}: icon entry ${i} points outside ICO bounds`)
    const image = buffer.subarray(imageOffset, imageOffset + bytes)
    if (image.length >= 8 && image.subarray(0, 8).equals(PNG_SIGNATURE)) {
      const dims = verifyPngBuffer(image, `${label}[${i} ${width}x${height}]`)
      assert.equal(dims.width, width, `${label}[${i}]: PNG width mismatch`)
      assert.equal(dims.height, height, `${label}[${i}]: PNG height mismatch`)
    }
    images.push(image)
  }
  return images
}

export function verifyWindowsExecutableIcon(executablePath, expectedIcoPath) {
  const expectedImages = verifyWindowsIcoBuffer(readFileSync(expectedIcoPath), expectedIcoPath)
  const builder = createRequire(import.meta.resolve('electron-builder'))
  const { NtExecutable, NtExecutableResource, Resource } = createRequire(builder.resolve('app-builder-lib'))('resedit')
  const exe = NtExecutable.from(readFileSync(executablePath), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries)
  assert(groups.length >= 1, `${executablePath}: missing PE RT_GROUP_ICON resource`)

  const expectedByBytes = new Set(expectedImages.map(image => Buffer.from(image).toString('base64')))
  const matchingGroup = groups.find(group => {
    if (group.icons.length !== expectedImages.length) return false
    const actual = new Set()
    for (const icon of group.icons) {
      const entry = resources.entries.find(item => item.type === 3 && item.id === icon.iconID && item.lang === group.lang)
      if (!entry) return false
      const payload = Buffer.from(entry.bin)
      if (payload.length >= 8 && payload.subarray(0, 8).equals(PNG_SIGNATURE)) {
        verifyPngBuffer(payload, `${executablePath}#icon-${icon.iconID}`)
      }
      actual.add(payload.toString('base64'))
    }
    return actual.size === expectedByBytes.size && [...actual].every(value => expectedByBytes.has(value))
  })
  assert(matchingGroup, `${executablePath}: embedded icon group does not match ${expectedIcoPath}`)
}
