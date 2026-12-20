import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { withProject, get, post, patch, cli, remote, children, stopChild, startServer } from './e2e.mjs'

const read = name => readFileSync(new URL('fixtures/jira-' + name + '.csv', import.meta.url), 'utf8')
const csv = read('valid')
await withProject(async ({ owner, file, editor, p, base, noAccess }) => {
  const who = await get('/whoami', owner)
  const people = { 'art.jira': who.user_id, 'qa.jira': editor.user_id }
  const input = { csv, source: 'Jira Tide', mapping: { people } }
  const plan = data => post(base + '/imports/plan', owner, data)
  const url = snapshot => base + '/imports/' + snapshot.plan_id
  const body = snapshot => ({ ...input, confirmation: snapshot.confirmation })
  const apply = (snapshot, fields = {}, options) =>
    post(url(snapshot) + '/apply', owner, { ...body(snapshot), ...fields }, options)
  const remoteArgs = [...remote(file), '--project', p.id]
  const byKey = key => cli([...remoteArgs, '--task', key, 'task', 'get'])
  const board = () => get(base + '/board', owner)
  await post(base + '/imports/plan', editor.token, input, { fail: 'forbidden' })
  const bad = await plan({ ...input, csv: read('errors') })
  const failures = bad.rows.filter(row => row.reason)
  assert.equal(bad.counts.total, 125)
  assert.equal(failures.length, 5, JSON.stringify(failures.slice(0, 6)))
  assert.equal(new Set(failures.map(row => row.line)).size, 5)
  const unmapped = await plan({ ...input, mapping: {} })
  assert.equal(unmapped.counts.created, 0)
  const test = await plan({ ...input, csv: '\uFEFFIssue id;Issue key;Summary;Blocks;Secret\r\n1001;JIR-1;"Маяк; ""луна""";404;omit-me',
    mapping: { delimiter: ';' } })
  assert.equal(test.counts.skipped_links, 1)
  assert.equal(test.rows[0].title, 'Маяк; "луна"')
  assert.deepEqual(test.report.ignored_columns, ['Secret'])
  assert(!JSON.stringify(test).includes('omit-me'))
  const snapshot = cli([...remoteArgs, 'import', 'plan'], input)
  assert.equal(snapshot.report.file_hash, createHash('sha256').update(csv).digest('hex'))
  assert.equal(snapshot.counts.created, 120)
  assert.equal(snapshot.counts.parents, 110)
  assert.equal(snapshot.counts.links, 15)
  assert.equal(snapshot.counts.skipped_links, 0)
  assert(snapshot.report.boundaries.length >= 3)
  await get(url(snapshot), editor.token, { fail: 'forbidden' })
  await get(noAccess + '/imports/' + snapshot.plan_id, owner, { fail: 'not_found' })
  for (const change of [{ csv: csv + '\n' }, { mapping: { people, delimiter: ',' } }, { source: 'Other' },
    { confirmation: 'invalid' }]) await apply(snapshot, change, { fail: 'import_changed' })
  assert.equal((await board()).total, 0)
  console.log('A7 preview: 120 creates, 110 parents, 15 blocks, five diagnosed rows, zero writes')
  const key = randomUUID()
  const partial = await apply(snapshot, { limit: 40 }, { key })
  assert.equal(partial.counts.processed, 40)
  assert(!partial.done)
  assert.equal((await board()).total, 40)
  assert.equal(children.size, 1)
  await stopChild([...children][0])
  await startServer()
  assert.deepEqual(await get(url(snapshot), owner), partial)
  assert.deepEqual(await apply(snapshot, { limit: 40 }, { key }), partial)
  const finished = cli([...remoteArgs, 'import', 'apply'], { ...body(snapshot), plan_id: snapshot.plan_id })
  assert(finished.done && finished.counts.processed === 120)
  assert.deepEqual(await apply(snapshot), finished)
  assert.equal((await board()).total, 120)
  const ids = new Map(finished.rows.map(row => [Number(row.old_key.slice(4)), row.task_id]))
  assert.equal(new Set(ids.values()).size, 120)
  const statuses = { Open: 'todo', Done: 'done', 'In Progress': 'in_progress', 'In Review': 'in_review' }
  const source = csv.split(/\r?\n/).filter(line => /^\d+,OLD-/.test(line))
  let parents = 0, links = 0
  for (let i = 1; i <= 120; i++) {
    const t = await get(base + '/tasks/OLD-' + i, owner)
    assert.equal(t.id, ids.get(i))
    assert.equal(t.type, i <= 10 ? 'epic' : i <= 90 ? 'task' : i <= 110 ? 'bug' : 'subtask')
    assert.equal(t.status, statuses[source[i - 1].split(',')[4]])
    assert.equal(t.assignee_id, i <= 90 ? who.user_id : editor.user_id)
    if (i > 10) {
      assert.equal(t.parent_id, ids.get(i > 110 ? i - 100 : (i - 11) % 10 + 1))
      parents++
    }
    for (const rel of t.links.filter(l => l.kind === 'blocks')) {
      assert(i >= 21 && i <= 35)
      assert.equal(rel.target_id, ids.get(i + 20))
      links++
    }
  }
  assert.deepEqual([parents, links], [110, 15])
  assert.equal(byKey('OLD-12').description, '=SUM(1,2)')
  const first = byKey('old-11')
  assert.match(first.description, /"ночной" режим, затем рассвет\.\r?\nСравнить/)
  assert.equal(first.id, ids.get(11))
  assert.deepEqual(cli([...remoteArgs, 'task', 'search'], { q: 'OLD-11' }).items.map(t => t.id), [first.id])
  const same = await plan(input)
  assert.equal(same.counts.unchanged, 120)
  await apply(same)
  assert.deepEqual(byKey(first.key), first)
  const revised = { ...input, csv: csv.replace(first.title, 'Проверить изменения источника') }
  const stale = await plan(revised)
  assert.equal(stale.counts.updated, 1)
  const local = 'Локальная правка маяка'
  await patch(base + '/tasks/' + first.id, owner, { title: local }, first.revision)
  await apply(stale, revised, { fail: 'import_stale' })
  const conflict = await plan(revised)
  assert.equal(conflict.counts.conflict, 1)
  assert.equal(conflict.counts.unchanged, 119)
  await apply(conflict, revised)
  assert.equal(byKey(first.key).title, local)
  assert.equal((await board()).total, 120)
  console.log('A7 restart after 40, 120 unique cards, 110 parents, 15 dependencies, people, aliases and local edit OK')
})
