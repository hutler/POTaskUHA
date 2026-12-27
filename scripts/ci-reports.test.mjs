import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checked, nodeCount, rustCount, stage } from './ci-reports.mjs'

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
})

test('F17 rejects partial and sensitive reports and stages no raw ZIP or database', t => {
  const root = mkdtempSync(join(tmpdir(), 'potask-ci-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value))
  mkdirSync(join(root, 'ci'))
  write('ci/report.json', { system: process.platform, steps: [{ passed: true }],
    tests: { web: 2, rust: 1, contract: 5, release: 3, guard: 3, smoke: 160 } })
  write('ci/private.json', { token: 'fixture' })
  write('ci/potask.db', {})
  writeFileSync(join(root, 'potask-sdk-0.8.0.zip'), Buffer.from([80, 75, 3, 4]))
  const check = () => stage('ci', undefined, root)
  assert.throws(check, /licenses.json/)
  const library = { type: 'npm', name: 'fixture', version: '1', license: 'MIT' }
  write('ci/licenses.json', [{ ...library, token: 'fixture' }])
  assert.throws(check, /credential/)
  write('ci/licenses.json', [library])
  check()
  const dir = join(root, 'ci-approved')
  assert.deepEqual(readdirSync(dir).sort(), ['licenses.json', 'report.json', 'sdk.json'])
  const sdk = JSON.parse(readFileSync(join(dir, 'sdk.json')))
  assert.equal(sdk.bytes, 4)
  assert.match(sdk.sha256, /^[a-f0-9]{64}$/)
  assert.throws(check, /EEXIST/)
})
