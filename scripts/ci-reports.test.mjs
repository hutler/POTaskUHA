import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checked, ciSteps, nodeCount, rustCount, stage, webLicenses } from './ci-reports.mjs'
import { archive } from '../sdk/bundle.mjs'

test('F17 requires real tests, including the selected WAL test', () => {
  const node = '# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
  assert.equal(nodeCount(node, 2), 2)
  assert.throws(() => nodeCount('', 2))
  assert.throws(() => nodeCount(node.replaceAll(' 2', ' 1'), 2))
  assert.throws(() => nodeCount(node.replace('skipped 0', 'skipped 1'), 2))
  const rust = 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out;'
  assert.equal(rustCount(rust, true), 1)
  assert.throws(() => rustCount(rust))
  assert.throws(() => rustCount(rust.replace('1 passed', '0 passed'), true))
  assert.throws(() => rustCount(rust.replace('0 ignored', '1 ignored'), true))
})

test('F17 never echoes raw command output on a failure', () => {
  const secret = 'fixture-token'
  for (const status of [1, 2, null]) {
    assert.throws(() => checked({ status, stdout: secret, stderr: 'tests/debug.mjs:5 ' + secret }, 'fixture'),
      e => e.message.includes('failed') && !e.message.includes(secret))
  }
  for (const [detail, expected] of [['Timeout 4000ms exceeded', 'navigation timeout'], ['net::ERR_FAILED', 'navigation error']]) {
    const stderr = 'page.goto: ' + detail + ' ' + secret + ' at tests/ux-prototype.mjs:16'
    assert.throws(() => checked({ status: 1, stderr }, 'browser'),
      e => e.message.includes('line 16') && e.message.includes(expected) && !e.message.includes(secret))
  }
})

test('F17 rejects partial and sensitive reports and stages no raw ZIP or database', t => {
  const { packages } = JSON.parse(readFileSync(new URL('../web/package-lock.json', import.meta.url)))
  const web = webLicenses(packages, '1.2.3')
  assert.equal(web.find(p => p.name === 'potask-web').version, packages[''].version ?? '1.2.3')
  assert.equal(web.find(p => p.name === 'node_modules/typescript').version, packages['node_modules/typescript'].version)
  assert.throws(() => webLicenses({ ...packages, 'node_modules/unknown': { license: 'MIT' } }, '1.2.3'), /Missing package version/)
  const root = mkdtempSync(join(tmpdir(), 'potask-ci-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value))
  mkdirSync(join(root, 'ci'))
  const steps = ciSteps('fixture').map(name => ({ name, passed: true }))
  const result = { system: process.platform, architecture: 'x64', rustc: 'host: fixture', steps,
    tests: { web: 2, rust: 1, contract: 5, release: 3, guard: 4, smoke: 160 } }
  write('ci/private.json', { token: 'fixture' })
  write('ci/potask.db', {})
  writeFileSync(join(root, 'potask-sdk-0.8.0.zip'), Buffer.from([80, 75, 3, 4]))
  const check = () => stage('ci', undefined, root)
  assert.throws(check, /licenses.json/)
  const library = { type: 'npm', name: 'fixture', version: '1', license: 'MIT' }
  write('ci/licenses.json', [{ ...library, token: 'fixture' }])
  assert.throws(check, /credential/)
  write('ci/licenses.json', [library])
  write('ci/report.json', { ...result, steps: steps.slice(0, 1) })
  assert.throws(check, /Missing, skipped/)
  write('ci/report.json', { ...result, steps: steps.map(s => s.name.endsWith('--browser-cache') ? steps[0] : s) })
  assert.throws(check, /Unexpected test selection/)
  write('ci/report.json', { ...result, tests: { ...result.tests, rust: '1' } })
  assert.throws(check, assert.AssertionError)
  write('ci/report.json', result)
  assert.throws(check, /SDK archive/)
  const zip = archive()
  writeFileSync(join(root, 'potask-sdk-0.8.0.zip'), zip)
  check()
  const dir = join(root, 'ci-approved')
  assert.deepEqual(readdirSync(dir).sort(), ['licenses.json', 'report.json', 'sdk.json'])
  const sdk = JSON.parse(readFileSync(join(dir, 'sdk.json')))
  assert.equal(sdk.bytes, zip.length)
  assert.match(sdk.sha256, /^[a-f0-9]{64}$/)
  assert.throws(check, /EEXIST/)
})

test('F17 requires both M16 reports for the same binaries and platform', t => {
  const root = mkdtempSync(join(tmpdir(), 'potask-pair-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const os = process.platform === 'win32' ? 'windows' : 'linux'
  const read = suffix => JSON.parse(readFileSync(new URL(
    '../docs/verification/m16/' + os + '-dee02f4-' + suffix + '.json', import.meta.url)))
  const pair = read('t147')
  const drill = read('interrupted')
  const check = () => stage('pair', 'l2', root)
  const write = data => writeFileSync(join(root, 'interrupted.json'), JSON.stringify(data))
  writeFileSync(join(root, 't147.json'), JSON.stringify(pair))
  assert.throws(check, /interrupted.json/)
  for (const diff of [{ system: 'other' }, { mode: 'links' }, { cleanup: false },
    { potask: { sha256: '0'.repeat(64) } }, { sharilla: { sha256: '0'.repeat(64) } }]) {
    write({ ...drill, ...diff })
    assert.throws(check, assert.AssertionError)
  }
  write(drill)
  check()
  assert.deepEqual(readdirSync(join(root, 'ci-approved')).sort(), ['interrupted.json', 't147.json'])
})
