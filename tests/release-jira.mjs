// T174. Offline, one-snapshot de-identification of the supported Jira CSV columns.
// Only --smoke imports the disposable tracker fixture. Never send an original file to it.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const header = ['Issue id', 'Issue key', 'Summary', 'Issue Type', 'Status', 'Priority',
  'Parent id', 'Blocks', 'Assignee', 'Fix Version/s', 'Description']
const limit = 50 * 1024 * 1024
const read = file => {
  assert(statSync(file).size <= limit)
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file))
}

// Strict comma-separated records, including quoted commas, doubled quotes and multiline text.
function parse(text) {
  const rows = []
  let row = []
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y
  while (cell.lastIndex < text.length) {
    const next = cell.exec(text)
    assert(next && row.length < 256)
    row.push((next[1]?.replaceAll('""', '"') ?? next[2]).trim())
    if (next[3] === ',' && cell.lastIndex < text.length) continue
    if (next[3] === ',') row.push('')
    assert(row.length <= 256 && rows.length <= 50000)
    rows.push(row)
    row = []
  }
  assert(rows.length > 1)
  const names = rows.shift().map(name => name.toLowerCase())
  assert(names.every(Boolean) && names.length === new Set(names).size)
  const positions = header.map(name => names.indexOf(name.toLowerCase()))
  assert(positions.slice(0, 3).every(i => i >= 0))
  return rows.map(fields => {
    assert(fields.length === names.length)
    return positions.map(i => fields[i] ?? '')
  })
}

function mask(text) {
  const rows = parse(text)
  const ids = new Map(), keys = new Map(), aliases = new Map()
  const alias = (prefix, value) => {
    if (!value) return ''
    if (!aliases.has(prefix)) aliases.set(prefix, new Map())
    const values = aliases.get(prefix)
    if (!values.has(value)) values.set(value, prefix + (values.size + 1))
    return values.get(value)
  }
  const choice = (prefix, value, options) =>
    options.find(v => v.toLowerCase() === value.toLowerCase()) ?? alias(prefix, value)
  rows.forEach(([id, key, title], i) => {
    assert(/^[0-9]+$/.test(id) && /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(key) && title)
    assert(!ids.has(id) && !keys.has(key))
    ids.set(id, String(100001 + i))
    keys.set(key, 'LAB-' + (i + 1))
  })
  const ref = value => ids.get(value) ?? keys.get(value) ?? alias('MISS-', value)
  const lines = rows.map(([id, key, , type, state, priority, parent, blocks, owner, version, desc], i) => [
    ids.get(id), keys.get(key), 'Task ' + (i + 1),
    choice('Type', type, ['Epic', 'Story', 'Task', 'Bug', 'Sub-task']),
    choice('State', state, ['Open', 'To Do', 'In Progress', 'In Review', 'Done', 'Closed', 'Resolved']),
    choice('Priority', priority, ['Highest', 'High', 'Medium', 'Normal', 'Low', 'Lowest']),
    ref(parent), blocks.split('|').map(v => ref(v.trim())).join('|'),
    alias('user', owner), alias('V', version), desc ? 'Description ' + (i + 1) : '',
  ].join(','))
  const csv = [header.join(','), ...lines, ''].join('\n')
  assert(Buffer.byteLength(csv) <= limit)
  const summary = {
    rows: rows.length, people: aliases.get('user')?.size ?? 0, missing: aliases.get('MISS-')?.size ?? 0,
    sha256: createHash('sha256').update(csv).digest('hex'),
  }
  return { csv, summary }
}

function verify(csv) {
  const clean = mask(csv)
  assert(clean.csv === csv)
  return clean.summary
}

async function smoke(binary) {
  const marker = randomUUID()
  const sample = 'Issue id,Issue key,Summary,Parent id,Blocks,Assignee,Secret\r\n' +
    '70,PRIV-1,"' + marker + ', ""x""\r\nY",,PRIV-2|PRIV-8,' + marker + ',=1+2\r\n' +
    '71,PRIV-2,Z,70,,' + marker + ',' + marker
  const checked = mask(sample)
  assert.equal(verify(checked.csv).missing, 1)
  assert(!checked.csv.includes(marker) && !checked.csv.includes('PRIV') && !checked.csv.includes('=1+2'))
  assert(checked.csv.includes('LAB-2|MISS-1') && checked.csv.includes(',100001,,user1,'))
  assert.throws(() => verify(checked.csv.replace('Task 1', marker)))
  assert.throws(() => mask(sample + '\n"broken'))
  assert.throws(() => mask(sample.replace('PRIV-2,Z', 'PRIV-1,Z')))
  const { csv, summary } = mask(read(new URL('./fixtures/jira-valid.csv', import.meta.url)))
  assert.deepEqual(verify(csv), summary)
  const { get, post, withProject } = await import('./e2e.mjs')
  await withProject(async ({ base, owner, editor }) => {
    const people = { user1: (await get('/whoami', owner)).user_id, user2: editor.user_id }
    const plan = await post(base + '/imports/plan', owner, { csv, source: 'jira-lab', mapping: { people } })
    assert.equal(plan.report.file_hash, summary.sha256)
    assert.equal(plan.counts.created, 120)
    assert.equal(plan.counts.parents, 110)
    assert.equal(plan.counts.links, 15)
    assert.equal(plan.counts.skipped_links, 0)
    assert.equal((await get(base + '/board', owner)).total, 0)
    console.log(JSON.stringify({ kind: 'smoke', source: 'synthetic', ...summary, parents: 110, links: 15, written: 0 }))
  }, resolve(binary))
}

const [mode, input, output] = process.argv.slice(2)
if (mode === '--smoke' && input && !output) await smoke(input)
else {
  try {
    assert(input)
    if (mode === '--verify' && !output) console.log(JSON.stringify(verify(read(input))))
    else {
      assert(mode === '--sanitize' && output)
      const { csv } = mask(read(input))
      const report = verify(csv)
      writeFileSync(output, csv, { flag: 'wx', mode: 0o600 })
      console.log(JSON.stringify(report))
    }
  } catch {
    // Do not echo file paths, source rows or parsed exceptions.
    console.error('CSV отклонён. Проверьте формат, обязательные поля, уникальность и путь нового файла.')
    process.exitCode = 1
  }
}
