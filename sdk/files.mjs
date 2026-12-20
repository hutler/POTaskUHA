import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { check, maxPackage } from './host.mjs'

export function readBounded(file, max = maxPackage) {
  const fd = openSync(file, 'r')
  try {
    const stat = fstatSync(fd)
    check(stat.isFile(), 'file')
    check(stat.size <= max, 'file', 'budget_exceeded')
    const buf = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset)
      if (!n) break
      offset += n
    }
    check(offset === stat.size, 'file_changed')
    return buf.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

export function readPackage(source) {
  return readBounded(statSync(source).isDirectory() ? join(source, 'extension.json') : source)
}
