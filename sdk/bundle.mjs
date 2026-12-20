// Stored ZIP entries with fixed DOS timestamps. Only this allowlist is shipped.
// No directory traversal, archiver executable or platform-specific dependencies.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

export const contracts = [
  'v1/types.d.ts', 'v1/manifest.schema.json', 'v1/event.schema.json',
  'v1/package.schema.json', 'v1/delivery.schema.json',
]
const files = [
  'LICENSE', 'README.md', 'sdk.mjs', 'bundle.mjs', 'files.mjs', 'host.mjs', 'external.mjs',
  'examples/rule/extension.json', 'examples/external/extension.json', ...contracts,
]

function le16(...numbers) {
  const b = Buffer.alloc(numbers.length * 2)
  numbers.forEach((v, i) => b.writeUInt16LE(v, 2 * i))
  return b
}
function le32(...numbers) {
  const b = Buffer.alloc(numbers.length * 4)
  numbers.forEach((v, i) => b.writeUInt32LE(v, 4 * i))
  return b
}
export function archive() {
  const entries = [], central = []
  const root = import.meta.dirname
  const standalone = existsSync(join(root, 'LICENSE'))
  let offset = 0
  for (const name of files) {
    const origin = standalone ? name : ({ LICENSE: '../LICENSE', 'README.md': '../docs/SDK.md' }[name] ?? name)
    const raw = readFileSync(join(root, origin))
    const path = Buffer.from(name)
    const common = Buffer.concat([
      le16(20, 0x800, 0, 0, 33), le32(crc32(raw), raw.length, raw.length), le16(path.length, 0),
    ])
    const record = Buffer.concat([le32(0x04034b50), common, path, raw])
    entries.push(record)
    central.push(Buffer.concat([
      le32(0x02014b50), le16(20), common, le16(0, 0, 0), le32(0, offset), path,
    ]))
    offset += record.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.concat([
    le32(0x06054b50), le16(0, 0, files.length, files.length), le32(directory.length, offset), le16(0),
  ])
  return Buffer.concat([...entries, directory, end])
}
