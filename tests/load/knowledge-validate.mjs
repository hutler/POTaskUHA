import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { checkBridge } from './knowledge.mjs'
import { rates } from './stats.mjs'

const { values, positionals } = parseArgs({
  options: { full: { type: 'boolean' }, smoke: { type: 'boolean' }, 'knowledge-mode': { type: 'string' } },
  allowPositionals: true,
})
const selected = values['knowledge-mode']
const modes = ['off', 'online', 'offline']
assert(values.full !== values.smoke && positionals.length && (!selected || modes.includes(selected)),
  'Usage: node tests/load/knowledge-validate.mjs (--full | --smoke) [--knowledge-mode off|online|offline] <reports...>')

function metric(op, count, threshold = Infinity) {
  assert.equal(op.target ?? count, count)
  assert.equal(op.sent, count)
  assert.equal(op.errors, 0)
  assert.equal(op.ok, count)
  assert.equal(op.latencyMs.n, count)
  assert(op.latencyMs.p95 > 0 && op.latencyMs.p95 <= threshold)
}

const seen = new Set()
let baseline
for (const path of positionals) {
  const report = JSON.parse(readFileSync(path, 'utf8'))
  const { binary, fixture, profile, host, knowledge } = report
  assert.equal(report.schema, 1)
  assert(!report.failure && !report.cleanupFailed)
  assert.equal(knowledge.peer, 'simulated-mtls')
  assert.equal(profile.mode, values.full ? 'full' : 'smoke')
  assert.equal(profile.tasks, 50000)
  assert.equal(profile.sessions, 100)
  assert.equal(profile.active, 500)
  assert.equal(fixture.counts.tasks, 50000)
  assert.equal(fixture.counts.comments, 100000)
  assert.equal(fixture.counts.active, 500)
  assert.equal(fixture.counts.members, 100)
  const { seconds, warmup } = profile
  assert(Number.isInteger(seconds) && seconds > 0 && Number.isInteger(warmup) && warmup >= 0)
  if (values.full) assert(seconds === 1800 && warmup === 300)
  const duration = Date.parse(report.finished) - Date.parse(report.started)
  assert(duration >= (seconds + warmup) * 1000 * Object.keys(knowledge.modes).length - 10)
  assert(Object.keys(knowledge.modes).length)
  for (const [mode, run] of Object.entries(knowledge.modes)) {
    assert(modes.includes(mode) && !seen.has(mode), 'Unknown or repeated mode')
    seen.add(mode)
    const { measured, bridge, audit, sse, checks, requestsSha256 } = run
    assert.deepEqual(run.profile, profile)
    assert.deepEqual(run.fixture, fixture)
    for (const digest of [binary.sha256, fixture.sha256, requestsSha256])
      assert.match(digest, /^[0-9a-f]{64}$/)
    const compare = { profile, binary, fixture: fixture.sha256, requestsSha256, os: host.os, arch: host.arch }
    baseline ??= compare
    assert.deepEqual(compare, baseline, 'Different server, OS, profile, fixture or local schedule')
    console.log(mode, host.os, 'p95 ms · board', measured.operations.board.latencyMs.p95,
      'write', measured.writes.latencyMs.p95, 'list', bridge.list.latencyMs.p95,
      'expected unavailable', bridge.list.unavailable, 'writer queue', measured.writer.queueMs.p95)
    assert.equal(checks.profile, !!values.full)
    for (const key of ['requests', 'plannedConflict', 'audit', 'sse', 'telemetry', 'boardP95', 'writeP95',
      'noContinuousGrowth', 'passed']) assert.equal(checks[key], true, mode + ' · ' + key)
    for (const [kind, rate] of Object.entries(rates)) {
      metric(measured.operations[kind], seconds * rate, kind === 'board' ? 300 : Infinity)
      if (warmup) metric(run.warmup.operations[kind], warmup * rate)
    }
    metric(measured.reads, seconds * 30)
    metric(measured.writes, seconds * 10, 500)
    assert.equal(measured.writer.queueMs.n, seconds * 10)
    assert.equal(measured.writer.heldMs.n, seconds * 10)
    assert.equal(audit.measuredMatched, seconds * 10)
    assert.equal(audit.warmupMatched, warmup * 10)
    assert.equal(audit.entries, (seconds + warmup) * 10)
    assert.equal(audit.integrity, true)
    assert.equal(sse.ready, 100)
    assert.equal(sse.allReceived, (seconds + warmup) * 1000)
    assert.deepEqual(bridge.checks, checkBridge(mode, profile, run))
    assert(Object.values(bridge.checks).every(Boolean), mode + ' bridge budget exceeded')
  }
  assert.equal(report.checks.passed, true)
}
assert.deepEqual([...seen].sort(), selected ? [selected] : modes.sort(), 'Incomplete F16 comparison')
console.log('F16', values.full ? 'full' : 'smoke', '·', seen.size, 'mode(s) · simulated SHARillA OK')
