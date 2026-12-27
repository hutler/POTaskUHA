// T171/T173. Offline consistency checks, not permission to publish.
// The current Beads DB and local ZIPs are explicitly optional inputs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(join(root, file))
const digest = file => createHash('sha256').update(read(file)).digest('hex')
const hex = /^[a-f0-9]{64}$/

function checkIdentity(row) {
  assert.match(row.version, /^1\.0\.0-rc\.[123]$/)
  assert.match(row.commit, /^[a-f0-9]{40}$/)
  assert(['win32', 'linux'].includes(row.os))
  assert.equal(row.name, `potask-${row.version}-${row.os}-x64.zip`)
  for (const key of ['sha256', 'manifest_sha256', 'binary_sha256']) assert.match(row[key], hex)
}

export function matchEvidence(file, evidence) {
  checkIdentity(file)
  checkIdentity(evidence)
  for (const key of ['name', 'commit', 'sha256', 'manifest_sha256', 'binary_sha256']) {
    assert.equal(file[key], evidence[key], 'Mismatched ' + key)
  }
}

export function checkInventory(data, archives = false) {
  assert.equal(data.schema, 1)
  assert.equal(data.baseline, '774a172389713b0aa78f7d195345453431b84499')
  assert.equal(data.license_sha256, digest('LICENSE'))
  assert.match(read('LICENSE').toString(), /^MIT License/)
  assert.equal(data.sdk.name, 'potask-sdk-0.8.0.zip')
  assert.match(data.sdk.sha256, hex)
  if (archives) assert.equal(digest('target/' + data.sdk.name), data.sdk.sha256)
  const files = data.local_archives
  assert.deepEqual(files.map(f => f.version + '/' + f.os).sort(),
    ['1.0.0-rc.1/linux', '1.0.0-rc.1/win32', '1.0.0-rc.2/win32', '1.0.0-rc.3/win32'])
  for (const file of files) {
    checkIdentity(file)
    assert(file.verified_files > 0)
    if (archives) assert.equal(digest('target/candidate/' + file.name), file.sha256, file.name)
    if (file.version !== '1.0.0-rc.1') continue
    const platform = file.os === 'win32' ? 'windows' : 'linux'
    const report = JSON.parse(read('docs/verification/' + platform + '-candidate.json'))
    assert.equal(report.os, file.os)
    assert.equal(report.version, file.version)
    assert.equal(report.commit, file.commit)
    assert.equal(report.manifest, file.manifest_sha256)
    assert.equal(report.sha256, file.binary_sha256)
    assert.deepEqual(report.steps.map(step => step.test), [
      'deploy', 'maintenance', 'update', 'audit', 'e2e', 'planning', 'delegation', 'integrations',
      'gantt', 'imports', 'extensions', 'cli-writes', 'ux-server', 'ux-board', 'ux-quality',
      'ux-gantt', 'ux-admin', 'observe',
    ])
    assert(report.steps.every(step => step.ok === true))
  }
  const reports = data.a12.reports
  assert.deepEqual(reports.map(r => r.os).sort(), ['linux', 'win32'])
  for (const report of reports) {
    checkIdentity(report)
    assert.equal(report.commit, '1722ef2a9f364280ceec6e40b30970c8818248b3')
    assert.equal(report.version, '1.0.0-rc.3')
    assert.equal(report.passed, 18)
    assert.equal(report.failed, 0)
    assert.equal(report.service, 'passed')
    assert.equal(report.from, 'potask 1.0.0-rc.2')
  }
  // The local Windows RC3 is a different build from the A12 archive of the same name.
  const a12 = reports.find(r => r.os === 'win32')
  const local = files.find(f => f.name === a12.name)
  for (const key of ['commit', 'sha256', 'binary_sha256']) assert.notEqual(local[key], a12[key])
}

// Only dependency metadata is needed. Never print issue descriptions or owner data.
export function checkGraph(issues) {
  const edges = new Map(issues.map(issue => [issue.id, (issue.dependencies ?? [])
    .filter(edge => edge.type === 'blocks').map(edge => edge.depends_on_id)]))
  const ids = new Map(Object.entries({
    A12: 'POTaskUHA-oqd', CI: 'POTaskUHA-fc0', PUB5: 'POTaskUHA-07g', PUB9: 'POTaskUHA-r09',
  }))
  const plan = read('docs/RELEASE-PLAN.md').toString()
  const rows = [...plan.matchAll(/^\| (T\d{3})( · [^|]+)? \| `(POTaskUHA-[\w.]+)` \| (.+?) \|$/gm)]
  for (const [, code, , id] of rows) {
    assert(!ids.has(code), 'Duplicate plan row ' + code)
    assert(edges.has(id), 'Missing Beads issue ' + id)
    ids.set(code, id)
  }
  const tasks = []
  let inputs = 0
  for (const [, code, oldTitle, id, cells] of rows) {
    const cols = cells.split(' | ')
    if (cols.length === 3) tasks.push(id)
    else if (!oldTitle) continue
    for (const ref of cols.at(-1).split(', ')) {
      if (ref === '—') continue
      assert(edges.get(id).includes(ids.get(ref)), 'Missing dependency ' + code + ' ← ' + ref)
      inputs++
    }
  }
  assert.equal(tasks.length, 37)
  assert.equal(inputs, 94)
  function ancestry(start) {
    const visiting = new Set(), done = new Set()
    function visit(id) {
      if (done.has(id)) return
      assert(!visiting.has(id), 'Cycle at ' + id)
      assert(edges.has(id), 'Unknown prerequisite ' + id)
      visiting.add(id)
      for (const parent of edges.get(id)) visit(parent)
      visiting.delete(id)
      done.add(id)
    }
    visit(ids.get(start))
    for (const id of ['POTaskUHA-oqd.6', 'POTaskUHA-12f']) {
      assert(!done.has(id), 'AstraAnim 1.1 blocks ' + start)
    }
    return done
  }
  const final = ancestry('T216')
  for (const id of tasks) assert(final.has(id), 'Unreachable task ' + id)
  const local = ancestry('T105')
  for (const code of ['T037','T065','T074','T085','T096','T114','T102','T103','T104','T212']) {
    assert(local.has(ids.get(code)), 'Absent prerequisite for T105 ' + code)
  }
  return { tasks: tasks.length, requiredEdges: inputs }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  assert(args.every(arg => ['--archives', '--beads'].includes(arg)), 'Use --archives and/or --beads')
  checkInventory(JSON.parse(read('docs/verification/m17/baseline.json')), args.includes('--archives'))
  console.log('M17 inventory OK' + (args.includes('--archives') ? ' including local ZIP hashes' : ' (reports only)'))
  if (args.includes('--beads')) {
    const options = { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }
    const rows = JSON.parse(execFileSync('bd', ['list', '--all', '--limit', '0', '--json'], options))
    console.log('M17 plan OK', checkGraph(rows))
    // Mutations only affect in-memory copies of the edges. No bd writes.
    const change = (id, edit) => rows.map(row => row.id === id
      ? { ...row, dependencies: edit(row.dependencies ?? []) } : row)
    const add = id => edges => [...edges, { type: 'blocks', depends_on_id: id }]
    assert.throws(() => checkGraph(change('POTaskUHA-kzd.6',
      edges => edges.filter(e => e.depends_on_id !== 'POTaskUHA-blf.3'))), /Missing dependency T105/)
    assert.throws(() => checkGraph(change('POTaskUHA-blf.7', add('POTaskUHA-oqd.6'))), /AstraAnim/)
    assert.throws(() => checkGraph(change('POTaskUHA-kzd.6', add('POTaskUHA-blf.7'))), /Cycle/)
    console.log('M17 graph negative checks OK')
  }
}
