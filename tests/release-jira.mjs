// T174. Offline, one-snapshot de-identification of the supported Jira CSV columns.
// Only verified, masked snapshots may enter the disposable tracker.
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

// T185. Only aggregate counts leave the fixture. The input must be canonical
// before we even import the harness or start a local process.
async function trial(csv, binary, source) {
  const summary = verify(csv)
  const records = parse(csv)
  assert(records.length >= 2)
  const fixture = await import('./e2e.mjs')
  const { get, post, patch, withProject, stopChild, startServer } = fixture
  await withProject(async ({ base, owner, file, p }) => {
    const people = {}
    for (const username of new Set(records.map(r => r[8]).filter(Boolean))) {
      const member = await post(base + '/members', owner, { username, role: 'member' })
      people[username] = member.user_id
    }
    assert.equal(new Set(Object.values(people)).size, summary.people)
    const input = { csv, source: 'jira-trial', mapping: { people } }
    const plan = (data = input) => post(base + '/imports/plan', owner, data)
    const url = snapshot => base + '/imports/' + snapshot.plan_id
    const apply = (snapshot, data = input, options) => post(url(snapshot) + '/apply', owner,
      { ...data, confirmation: snapshot.confirmation }, options)
    const first = await plan()
    assert.equal(first.report.file_hash, summary.sha256)
    assert.equal(first.counts.total, summary.rows)
    assert.equal(first.counts.created + first.counts.rejected, summary.rows)
    assert(first.counts.created > 0)
    const board = () => get(base + '/board', owner)
    await apply(first, { ...input, csv: csv + '\n' }, { fail: 'import_changed' })
    assert.equal((await board()).total, 0)
    const key = randomUUID()
    const chunk = { ...input, limit: Math.min(40, summary.rows - 1) }
    const partial = await apply(first, chunk, { key })
    assert(!partial.done && partial.counts.processed === chunk.limit)
    await stopChild(fixture.server)
    await startServer()
    assert.deepEqual(await get(url(first), owner), partial)
    assert.deepEqual(await apply(first, chunk, { key }), partial)
    const done = await apply(first)
    assert(done.done && done.counts.processed === summary.rows)
    assert.deepEqual(await apply(first), done)
    const cards = done.rows.filter(r => r.status === 'created')
    assert.equal(cards.length, first.counts.created)
    assert.equal((await board()).total, cards.length)
    const ids = new Map(cards.map(r => [r.old_key, r.task_id]))
    assert.equal(new Set(ids.values()).size, cards.length)
    const aliases = new Map(records.flatMap(([id, name]) => [[id, ids.get(name)], [name, ids.get(name)]]))
    let parents = 0, links = 0
    const assigned = new Set()
    for (const r of cards) {
      const row = records[r.line - 2]
      assert.equal(row[1], r.old_key)
      const t = await get(base + '/tasks/' + r.old_key, owner)
      assert.equal(t.id, r.task_id)
      assert.equal(t.assignee_id, people[row[8]] ?? null)
      if (t.assignee_id) assigned.add(t.assignee_id)
      if (t.parent_id) {
        assert.equal(t.parent_id, aliases.get(row[6]))
        parents++
      }
      const targets = new Set(row[7].split('|').map(v => aliases.get(v)))
      for (const link of t.links.filter(l => l.kind === 'blocks')) {
        assert(targets.delete(link.target_id))
        links++
      }
    }
    assert.deepEqual([parents, links], [first.counts.parents, first.counts.links])
    assert.equal(done.report.link_issues.length, first.counts.skipped_links)
    const same = await plan()
    assert.equal(same.counts.unchanged, cards.length)
    await apply(same)
    const probe = cards[0]
    const path = base + '/tasks/' + probe.old_key
    const card = await get(path, owner)
    const matches = fixture.cli([...fixture.remote(file), '--project', p.id, 'task', 'search'], { q: probe.old_key })
    assert(matches.items.some(t => t.id === card.id))
    const changed = { ...input, csv: csv.replace(',' + card.title + ',', ',Source revision,') }
    const stale = await plan(changed)
    assert.equal(stale.counts.updated, 1)
    const edit = await patch(path, owner, { title: 'Local revision' }, card.revision)
    await apply(stale, changed, { fail: 'import_stale' })
    const conflict = await plan(changed)
    assert.equal(conflict.counts.conflict, 1)
    await apply(conflict, changed)
    assert.equal(edit.title, 'Local revision')
    assert.equal((await get(path, owner)).title, 'Local revision')
    assert.equal((await board()).total, cards.length)
    console.log(JSON.stringify({ kind: 'trial', source, ...summary, created: cards.length,
      assigned: assigned.size, parents, links, skippedLinks: first.counts.skipped_links,
      rejected: first.counts.rejected, resumedAfter: chunk.limit, unchanged: same.counts.unchanged,
      conflicts: conflict.counts.conflict, localEditPreserved: true }))
  }, resolve(binary))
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
  await trial(csv, binary, 'synthetic')
}

const [mode, input, output] = process.argv.slice(2)
if (mode === '--smoke' && input && !output) await smoke(input)
else {
  try {
    assert(input)
    if (mode === '--trial' && output) await trial(read(input), output, 'masked')
    else if (mode === '--verify' && !output) console.log(JSON.stringify(verify(read(input))))
    else {
      assert(mode === '--sanitize' && output)
      const { csv } = mask(read(input))
      const report = verify(csv)
      writeFileSync(output, csv, { flag: 'wx', mode: 0o600 })
      console.log(JSON.stringify(report))
    }
  } catch {
    // Do not echo file paths, source rows or parsed exceptions.
    console.error(mode === '--trial'
      ? 'Проверка не завершена. Нужен проверенный CSV минимум с двумя строками, допустимыми назначениями и связями и исполняемый файл трекера.'
      : 'CSV отклонён. Проверьте формат, обязательные поля, уникальность и путь нового файла.')
    process.exitCode = 1
  }
}
