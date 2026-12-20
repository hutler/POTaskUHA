import { execFile } from 'node:child_process'
import { statSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
const exec = promisify(execFile)
export const rounded = (n) => Math.round(n * 1000) / 1000
export function percentiles(values) {
  const sorted = values.sort((a, b) => a - b)
  const at = (q) => (sorted.length ? rounded(sorted[Math.ceil(sorted.length * q) - 1]) : null)
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
}
export function dbSize(file) {
  return [file, file + '-wal', file + '-shm'].reduce(
    (sum, path) => sum + (statSync(path, { throwIfNoEntry: false })?.size || 0),
    0,
  )
}
export async function serverRss(pid) {
  try {
    if (process.platform === 'linux') {
      const status = readFileSync('/proc/' + pid + '/status', 'utf8')
      return {
        current: Number(status.match(/^VmRSS:\s*(\d+)/m)?.[1]) * 1024,
        peak: Number(status.match(/^VmHWM:\s*(\d+)/m)?.[1]) * 1024,
      }
    }
    if (process.platform === 'win32') {
      const result = await exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$proc=Get-Process -Id ' + pid + '; $proc.WorkingSet64; $proc.PeakWorkingSet64',
        ],
        { windowsHide: true, timeout: 10000 },
      )
      const [current, peak] = result.stdout.trim().split(/\s+/).map(Number)
      return { current, peak }
    }
  } catch {}
  return null
}
export const rates = { board: 15, card: 10, search: 5, update: 6, transition: 2, comment: 2 }
export function metrics(rows, seconds) {
  const writes = rows.filter((r) => r.write)
  const reads = rows.filter((r) => !r.write)
  const elapsed = Math.max(
    seconds,
    rows.reduce((t, r) => Math.max(t, r.finished / 1000), 0),
  )
  const line = (group) => {
    const ok = group.filter((r) => r.success)
    return {
      sent: group.length,
      ok: ok.length,
      errors: group.length - ok.length,
      okPerSec: rounded(ok.length / elapsed),
      dispatchedInWindow: group.filter((r) => r.sent - r.anchor < seconds * 1000).length,
      completedOnTime: ok.filter((r) => r.finished <= seconds * 1000).length,
      latencyMs: percentiles(group.map((r) => r.latency)),
    }
  }
  const operations = {}
  for (const [kind, rate] of Object.entries(rates)) {
    operations[kind] = { target: seconds * rate, ...line(rows.filter((r) => r.kind === kind)) }
  }
  const queues = writes.flatMap((r) => r.timing?.queue ?? [])
  const writers = writes.flatMap((r) => r.timing?.writer ?? [])
  const errors = {}
  for (const row of rows) if (!row.success) errors[row.failure] = (errors[row.failure] || 0) + 1
  return {
    operations,
    reads: line(reads),
    writes: line(writes),
    errors,
    elapsedSec: rounded(elapsed),
    writer: {
      queueMs: percentiles(queues),
      heldMs: percentiles(writers),
      busyPercent: rounded(writers.reduce((a, b) => a + b, 0) / elapsed / 10),
    },
    dispatchDelayMs: percentiles(rows.map((r) => r.dispatchDelay)),
    inflight: percentiles(rows.map((r) => r.inflight)),
  }
}
