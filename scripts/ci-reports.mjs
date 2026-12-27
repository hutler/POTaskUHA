// Acceptance gates for the five GitHub workflows. Only explicit, checked
// reports go into a fresh staging directory. Never upload target/ci wholesale.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

export function nodeCount(stdout, minimum) {
  const values = Object.fromEntries([...stripVTControlCharacters(stdout)
    .matchAll(/^(?:#|ℹ) (tests|pass|fail|skipped|cancelled|todo) (\d+)\s*$/gm)]
    .map(([, name, value]) => [name, Number(value)]))
  // Node also reports a file with zero matching test cases as one passing file.
  assert(values.pass >= minimum && values.pass === values.tests, 'Missing Node test cases')
  for (const name of ['fail', 'skipped', 'cancelled', 'todo']) assert.equal(values[name], 0, name)
  return values.pass
}

export function rustCount(stdout, exact = false) {
  const text = stripVTControlCharacters(stdout)
  const results = [...text.matchAll(/^test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;/gm)]
  let total = 0
  for (const [, passed, failed, ignored, measured, filtered] of results) {
    assert.equal(Number(failed) + Number(ignored) + Number(measured), 0, 'Unexecuted Rust tests')
    if (!exact) assert.equal(Number(filtered), 0, 'Unexpected test filter')
    total += Number(passed)
  }
  // Empty doc-test suites are fine as long as real tests ran.
  assert(total > 0 && (!exact || total === 1), 'Missing Rust test cases')
  return total
}

// Test assertion diffs, arguments and raw process output may contain credentials.
export function checked(result, label) {
  if (result.status !== 0 || result.error) {
    const line = result.stderr?.match(/(?:tests|scripts)[\\/][\w.-]+\.mjs:(\d+)/)?.[1]
    throw Error(label + ' failed (' + (result.status ?? 'spawn/signal') + ')' + (line ? ' at line ' + line : ''))
  }
  return result.stdout
}

function command(binary, args, label) {
  const result = spawnSync(binary, args, {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
  })
  return checked(result, label)
}

function checkpoint() {
  const name = 'checkpoint::tests::checkpoint_keeps_snapshot_and_durable_writes'
  const out = command('cargo', ['test', '--locked', '--release', '-p', 'potask-store',
    '--lib', name, '--', '--exact'], 'WAL checkpoint')
  rustCount(out, true)
  assert(stripVTControlCharacters(out).includes('test ' + name + ' ... ok'))
  console.log(name, 'passed')
}

function safe(value) {
  if (typeof value === 'string') {
    assert(!/-----BEGIN [^-]*PRIVATE KEY-----|Bearer\s+\S+|SQLite format 3|^PK\x03\x04/i.test(value),
      'Unexpected sensitive content in report')
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assert(!/^(?:authorization|password|token|secret|cookie|private_key|pairing_code|attestation|activation_code)$/i.test(key),
        'Unexpected credential field in report')
      safe(child)
    }
  }
}

function sequence(steps, field, expected, passed) {
  assert(Array.isArray(steps) && steps.length === expected.length && steps.every(passed),
    'Missing, skipped or failed checks')
  assert(steps.every((step, index) => step[field] === expected[index]), 'Unexpected test selection')
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function stage(kind, variant, root = 'target') {
  const approved = new Map()
  function read(path) {
    const file = join(root, path)
    assert(lstatSync(file).isFile(), 'Expected a regular file')
    const bytes = readFileSync(file)
    assert(bytes.length > 0, 'Empty report')
    return bytes
  }
  function report(path) {
    let value
    try { value = JSON.parse(read(path)) } catch { throw Error('Missing or invalid ' + path) }
    safe(value)
    approved.set(basename(path), JSON.stringify(value, null, 2) + '\n')
    return value
  }
  switch (kind) {
    case 'ci': {
      const inventory = report('ci/licenses.json')
      assert(inventory.length && inventory.every(p => p.type && p.name && p.version && p.license))
      const result = report('ci/report.json')
      assert(result.system === process.platform && result.steps.length && result.steps.every(s => s.passed === true))
      const { web, rust, contract, release, guard, smoke } = result.tests
      assert(web >= 2 && rust > 0 && contract >= 5 && release >= 3 && guard >= 3 && smoke > 0)
      const version = '0.8.0'
      const zip = read('potask-sdk-' + version + '.zip')
      assert.equal(zip.readUInt32LE(0), 0x04034b50, 'Expected SDK archive')
      const sdk = { version, bytes: zip.length, sha256: digest(zip) }
      approved.set('sdk.json', JSON.stringify(sdk, null, 2) + '\n')
      break
    }
    case 'candidate': {
      assert(['upgrade', 'load'].includes(variant))
      const rc = report('ci/candidate.json')
      const operator = report('ci/operator.json')
      assert(rc.os === process.platform && rc.os === operator.os && rc.version === operator.version)
      assert(rc.sha256 === operator.binary && /^[a-f0-9]{64}$/.test(rc.sha256))
      assert(operator.passes.length === 2 && operator.passes.every((p, i) => p.existing === Boolean(i) && p.commands.length))
      sequence(rc.steps, 'test', [
        'deploy', 'maintenance', 'update', 'audit', 'e2e', 'planning', 'delegation', 'integrations',
        'gantt', 'imports', 'extensions', 'cli-writes', 'ux-server', 'ux-board', 'ux-quality',
        'ux-gantt', 'ux-admin', 'observe',
      ], step => step.ok === true)
      if (variant === 'upgrade') assert.equal(rc.upgrade?.from, 'potask 1.0.0-rc.2')
      else {
        const load = report('ci/load.json')
        assert(!rc.upgrade && load.binary.sha256 === rc.sha256 && load.checks.passed && load.checks.profile)
      }
      assert(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(rc.version))
      const name = 'potask-' + rc.version + '-' + process.platform + '-x64.zip'
      const sum = read('candidate/' + name + '.sha256').toString('utf8')
      assert(sum === digest(read('candidate/' + name)) + '  ' + name + '\n', 'Candidate checksum mismatch')
      approved.set(name + '.sha256', sum)
      break
    }
    case 'native': {
      const checks = report('m16-report/checks.json')
      const native = report('m16-report/native.json')
      assert(checks.trackerChecks === 'passed' && native.cleanup && native.tracker.localAuth)
      sequence(checks.steps, 'script', ['knowledge-recovery', 'knowledge', 'knowledge-agent', 'knowledge-native'],
        step => step.status === 'passed')
      assert(native.personalDraft.otherUser === 404 && native.sharilla.revoked === 404)
      assert([checks.joint, native.a14, native.a15, native.a16].every(v => v === 'blocked'))
      break
    }
    case 'pair': {
      assert(['links', 'l2'].includes(variant))
      const pair = report('t147.json')
      assert(pair.passed && pair.cleanup && pair.browser.cacheIsolated && pair.checks.pairs >= 2)
      if (variant === 'l2') {
        const drill = report('interrupted.json')
        assert(drill.passed && drill.cleanup && drill.checks.interrupted.bridgeStopped)
        assert(pair.potask.sha256 === drill.potask.sha256 && pair.sharilla.sha256 === drill.sharilla.sha256)
        const decisions = pair.checks.decisions
        assert(decisions.cases.length === 4 && decisions.stale.length === 2 && decisions.races === 6)
      } else assert.equal(pair.mode, 'links')
      break
    }
    case 'load': {
      const mode = process.env.MODE
      assert(['off', 'online', 'offline'].includes(mode))
      const os = process.platform === 'win32' ? 'windows' : 'ubuntu'
      const load = report('ci/' + os + '-latest-' + mode + '.json')
      // Failed performance budgets still need a diagnostic report. The preceding
      // knowledge-validate step owns the verdict and is never continue-on-error.
      assert(load.profile.mode === 'full' && load.knowledge.modes[mode].measured.operations.board.sent > 0)
      break
    }
    default: throw Error('Unknown CI report set')
  }
  const dir = join(root, 'ci-approved')
  mkdirSync(dir)
  for (const [name, data] of approved) writeFileSync(join(dir, name), data, { flag: 'wx' })
}

if (import.meta.main) {
  const [, , kind, variant] = process.argv
  if (kind === 'run') {
    assert(/^(tests|scripts)\/[\w-]+\.mjs$/.test(variant))
    command(process.execPath, process.argv.slice(3), variant)
    console.log(variant, 'passed')
  } else if (kind === 'checkpoint') checkpoint()
  else stage(kind, variant)
}
