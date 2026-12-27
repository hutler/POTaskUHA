import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { checkInventory, matchEvidence } from '../scripts/release-audit.mjs'

const baseline = JSON.parse(readFileSync(new URL('../docs/verification/m17/baseline.json', import.meta.url)))

test('A17 validates historical evidence independently of the local build directory', () => {
  checkInventory(baseline)
  for (const row of baseline.a12.reports) matchEvidence(row, { ...row })
})

test('A17 cannot reuse A12 for another RC3 with the same archive name', () => {
  const report = baseline.a12.reports.find(r => r.os === 'win32')
  const file = baseline.local_archives.find(f => f.name === report.name)
  assert.equal(report.version, file.version)
  assert.throws(() => matchEvidence(file, report), /Mismatched commit/)
  for (const field of ['sha256', 'binary_sha256', 'manifest_sha256']) {
    assert.throws(() => matchEvidence(file, { ...file, [field]: report[field] }), /Mismatched/)
  }
})

test('A17 rejects missing platforms, incomplete checks, wrong artifacts and failed services', () => {
  for (const change of [
    d => { d.baseline = '0'.repeat(40) },
    d => d.a12.reports.pop(),
    d => d.a12.reports.push(d.a12.reports[0]),
    d => { d.a12.reports[0].passed = 0 },
    d => { d.a12.reports[1].failed = 1 },
    d => { d.a12.reports[0].service = 'skipped' },
    d => { d.local_archives[0].binary_sha256 = '0'.repeat(64) },
    d => { d.local_archives[1].verified_files = 0 },
    d => { d.local_archives = [] },
    d => { d.license_sha256 = '0'.repeat(64) },
  ]) {
    const data = structuredClone(baseline)
    change(data)
    assert.throws(() => checkInventory(data), assert.AssertionError)
  }
})
