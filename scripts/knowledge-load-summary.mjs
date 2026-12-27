// GitHub job summaries contain only measured counters, never requests, URLs or identities.
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const rows = []
const number = v => Number.isFinite(v) ? v : '—'
let table = '### F16 · tracker with simulated SHARillA · milliseconds\n\n' +
  '| Runner | Mode | Board p95 | Write p95 | List p95 | Writer wait p95 | Writer held p95 | Max RPC | Expected 503 | Matched writes | Checks |\n' +
  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|\n'
let reference
for (const os of ['windows', 'ubuntu']) {
  const values = []
  for (const mode of ['off', 'online', 'offline']) {
    const file = join(process.argv[2], os + '-latest-' + mode + '.json')
    const report = JSON.parse(readFileSync(file, 'utf8'))
    const run = report.knowledge.modes[mode]
    const { measured, bridge, audit, requestsSha256 } = run
    const input = [report.profile, report.fixture.sha256, requestsSha256]
    reference ??= input
    assert.deepEqual(input, reference, 'Expected one workload across all six runs')
    assert.equal(report.host.os, os === 'windows' ? 'win32' : 'linux')
    const board = number(measured.operations.board.latencyMs.p95)
    const write = number(measured.writes.latencyMs.p95)
    const list = number(bridge.list.latencyMs.p95)
    const expected = number(bridge.list.unavailable + bridge.open.unavailable)
    const fields = [os, mode, board, write, list, number(measured.writer.queueMs.p95),
      number(measured.writer.heldMs.p95), number(bridge.peak), expected, number(audit.measuredMatched),
      report.checks.passed ? 'pass' : 'fail']
    table += '| ' + fields.join(' | ') + ' |\n'
    if (!report.checks.passed) {
      const failures = checks => Object.keys(checks).filter(key => !checks[key] && key !== 'passed')
      console.error(os, mode, 'failed checks', failures(run.checks), failures(bridge.checks),
        'warmup errors', run.warmup?.errors, 'unacknowledged writes', audit.committedWithoutAck,
        'capabilities', bridge.calls.capabilities, 'of', bridge.target, 'unexpected replies', bridge.unexpected)
    }
    values.push(mode + ' ' + [board, write, list].join('/') + ' q' + number(measured.writer.queueMs.p95)
      + ' rpc' + number(bridge.peak) + ' 503=' + expected)
  }
  rows.push(os + ' p95 ms board/write/list ' + values.join(' · '))
}
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table)
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'rows=' + JSON.stringify(rows) + '\n')
