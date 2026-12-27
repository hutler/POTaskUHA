// Isolated tracker drills. Exit 2 means prerequisites are missing or joint acceptance is blocked.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, platform, release } from 'node:os'
import { join, resolve } from 'node:path'

const [potask, rc3, sharilla, output, baseline] = process.argv.slice(2)
assert(potask && rc3 && sharilla && output && (!baseline || ['--baseline-m05', '--baseline-m06'].includes(baseline)),
  'node scripts/knowledge-check.mjs POTASK RC3 SHARILLA NEW_DIR [--baseline-m05 | --baseline-m06]')
const dir = resolve(output)
assert(!existsSync(dir), 'Use a new report directory')
mkdirSync(dir, { recursive: true })
const report = {
  schema: 1, platform: platform(), release: release(), arch: arch(), node: process.version,
  commit: /^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? '') ? process.env.GITHUB_SHA : null,
  joint: 'blocked', steps: [],
}
const save = () => writeFileSync(join(dir, 'checks.json'), JSON.stringify(report, null, 2) + '\n')
let failed = false, blocked = false
function check(script, args, command) {
  const started = Date.now()
  const run = spawnSync(process.execPath, ['tests/' + script + '.mjs', ...args], {
    windowsHide: true, encoding: 'utf8', timeout: 240000,
  })
  const status = run.status === 0 ? 'passed' : run.status === 2 ? 'blocked' : 'failed'
  failed ||= status === 'failed'
  blocked ||= status === 'blocked'
  const step = { script, command: 'node tests/' + script + '.mjs ' + command, status, ms: Date.now() - started }
  if (script === 'knowledge' && status === 'passed') {
    const line = run.stdout.split(/\r?\n/).find(line => line.startsWith('M16 timing ms '))
    const { revokeMs, hiddenMs, closedMs } = JSON.parse(line.slice('M16 timing ms '.length))
    assert([revokeMs, hiddenMs, closedMs].every(v => Number.isSafeInteger(v) && v >= 0))
    step.timing = { revokeMs, hiddenMs, closedMs }
  }
  if (script === 'knowledge-recovery' && status !== 'failed') {
    step.result = JSON.parse(run.stdout.trim().split('\n').at(-1))
    assert.equal(step.result.cleanup, 'ok')
    assert.equal(step.result.joint, false)
  }
  // Never publish arbitrary process output, error text, arguments, or paths.
  if (status === 'failed') {
    step.line = Number(run.stderr?.match(/(?:knowledge[\w-]*|e2e)\.mjs:(\d+)/)?.[1]) || null
    if (run.error) step.spawn = run.error.code
  }
  console.log(JSON.stringify(step))
  report.steps.push(step)
  save()
}
save()
if (!existsSync(potask)) {
  report.tracker = 'missing'
  blocked = true
} else {
  check('knowledge-recovery', [potask, rc3], 'POTASK RC3')
  check('knowledge', [potask], 'POTASK')
  check('knowledge-agent', [], '')
  const native = join(dir, 'native.json')
  check('knowledge-native', [potask, sharilla, native, ...(baseline ? [baseline] : [])],
    'POTASK SHARILLA NEW.json' + (baseline ? ' ' + baseline : ''))
  if (existsSync(native)) {
    const result = JSON.parse(readFileSync(native, 'utf8'))
    assert.equal(result.a16, 'blocked')
    assert(result.cleanup)
    console.log(JSON.stringify(result))
  }
}
report.trackerChecks = failed ? 'failed' : blocked ? 'blocked' : 'passed'
save()
console.log('A16 blocked. Tracker checks:', report.trackerChecks)
process.exitCode = failed ? 1 : blocked || !baseline ? 2 : 0
