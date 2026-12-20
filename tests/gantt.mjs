// A11: task schedules use the existing board/search, write and history contracts.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cli, get, mcp, patch, post, remote, send, tokenFile, withProject } from './e2e.mjs'

await withProject(async ({ owner, file, editor, p, base, noAccess }) => {
  const cmd = (...args) => [...remote(file), '--project', p.id, ...args]
  const tasks = base + '/tasks'
  const path = t => tasks + '/' + t.id
  const create = input => post(tasks, owner, input)
  const [art, sound] = (await get(base + '/teams', owner)).items
  const epic = await create({ type: 'epic', title: 'Побережье' })
  const phase = cli(cmd('task', 'create'), {
    title: 'Модели', parent_id: epic.id, due_date: '2028-02-29', team_id: art.id,
  })
  const follow = await create({
    title: 'Озвучка', parent_id: epic.id, team_id: sound.id,
    start_date: '2028-02-29', due_date: '2028-03-01',
  })
  const oneDay = await create({
    title: 'Запись', start_date: '2028-02-29', due_date: '2028-02-29',
  })
  const start = await create({ title: 'Маяк', start_date: '2028-02-28' })
  const none = await create({ title: 'Туман', estimate: 5 })
  const sprint = await post(base + '/sprints', owner, {
    name: 'Проработка', team_id: sound.id, start_date: '2028-02-01', end_date: '2028-03-07',
  })
  const board = () => get(base + '/board', owner)
  for (const t of [none, follow]) {
    await post(path(t) + '/move', owner, { sprint_id: sprint.id }, { revision: (await board()).revision })
  }
  const link = (t, kind) => post(path(t) + '/links', owner, { kind, target_id: follow.id })
  await link(oneDay, 'blocks')
  await link(phase, 'blocks')
  await link(start, 'related')
  await post(path(oneDay) + '/transitions', owner, { status: 'done' }, { revision: oneDay.revision })
  const other = await post(noAccess + '/tasks', owner, { title: 'Закрытый проект' })
  await post(path(follow) + '/links', owner, { kind: 'blocks', target_id: other.id }, { fail: 'not_found' })

  const scope = ['board.get', 'task.search', 'task.get', 'task.context']
  const reader = await post(base + '/agents', owner, { name: 'Observer', scopes: scope })
  const client = await mcp(tokenFile(reader.token), p.id)
  const expected = await board()
  const row = (result, task) => result.items.find(t => t.id === task.id)
  assert.deepEqual(row(expected, follow).blocked_by_ids, [phase.id, oneDay.id])
  assert.equal(row(expected, follow).parent_id, epic.id)
  assert.equal(row(expected, follow).sprint_id, sprint.id)
  assert.equal(row(expected, start).due_date, undefined)
  assert.equal(row(expected, phase).start_date, undefined)
  assert.equal(row(expected, none).start_date, undefined)
  assert.equal(row(expected, none).due_date, undefined)
  assert(!JSON.stringify(expected).includes(other.id))
  const projection = t => [t.id, t.parent_id, t.start_date, t.due_date, t.blocked_by_ids]
  for (const name of ['board_get', 'task_search']) {
    const all = []
    let cursor
    do {
      const result = await client.call(name, { limit: 2, cursor })
      all.push(...result.items)
      cursor = result.next_cursor
      assert(all.length <= result.total)
    } while (cursor)
    assert.deepEqual(all.map(projection), expected.items.map(projection))
  }
  const context = await client.call('task_context', { task_id: follow.key })
  for (const name of ['start_date', 'due_date']) {
    assert.equal(context.facts.find(f => f.kind === name).text, follow[name])
  }
  await get(noAccess + '/board', reader.token, { fail: 'not_found' })
  const args = { task_id: follow.id, expected_revision: follow.revision, start_date: null }
  await client.call('task_update', { ...args, idempotency_key: randomUUID() }, true)
  await client.close()
  console.log('A11: paged projections, active dependencies, teams, sprint and task context OK')

  const target = path(follow)
  const history = () => get(target + '/history', owner).then(v => v.items.filter(e => e.action === 'task.update'))
  const invalid = { fail: 'invalid_input', status: 400 }
  for (const date of ['0000-01-01', '2027-02-29', '2028-02-30', '2028-2-29', ' 2028-02-29', '2028-02-29T01:00Z']) {
    await post(tasks, owner, { title: 'Ошибка', start_date: date }, invalid)
  }
  await post(tasks, owner, { title: 'Ошибка', start_date: '2028-03-01', due_date: '2028-02-29' }, invalid)
  await patch(target, editor.token, { start_date: '2028-03-02' }, follow.revision, invalid)
  await patch(target, editor.token, { due_date: '2028-02-28' }, follow.revision, invalid)
  const { code } = await post(base + '/members', owner, { username: 'observer', role: 'viewer' })
  const viewer = await post('/auth/activate', null, { username: 'observer', password: randomUUID(), code })
  assert.equal((await get(target, viewer.token)).start_date, follow.start_date)
  await patch(target, viewer.token, { start_date: null }, follow.revision, { fail: 'forbidden' })
  assert.deepEqual(await history(), [])
  const stalePage = await get(base + '/board?limit=2', owner)
  const neighbour = await get(path(phase), owner)
  const dates = [
    { start_date: '2028-03-31', due_date: '2028-04-01' },
    { start_date: '2028-04-30', due_date: '2028-05-01' },
  ]
  const keys = [randomUUID(), randomUUID()]
  const actors = [editor.token, owner]
  const race = await Promise.all(actors.map((token, i) => send('/api/v1' + target, {
    method: 'PATCH', token, revision: follow.revision, key: keys[i], body: dates[i],
  })))
  assert.deepEqual(race.map(r => r.status).sort(), [200, 412])
  const winner = race.findIndex(r => r.status === 200)
  const moved = JSON.parse(race[winner].bytes).data
  const conflict = JSON.parse(race[1 - winner].bytes).error
  assert.equal(conflict.code, 'revision_conflict')
  assert.equal(conflict.current_revision, moved.revision)
  assert.deepEqual(await patch(target, actors[winner], dates[winner], follow.revision, { key: keys[winner] }), moved)
  const changes = await history()
  assert.equal(changes.length, 1)
  for (const field of ['start_date', 'due_date']) {
    assert.deepEqual(changes[0].details.changes[field], { before: follow[field], after: dates[winner][field] })
  }
  await get(base + '/board?limit=2&cursor=' + stalePage.next_cursor, owner, { fail: 'cursor_expired' })
  const clearStart = cli(cmd('task', 'update'), { ...args, expected_revision: moved.revision })
  assert.equal(clearStart.start_date, null)
  assert.equal(clearStart.due_date, moved.due_date)
  const writer = await post(base + '/agents', owner, { name: 'Scheduler', scopes: ['task.update'] })
  const edit = await mcp(tokenFile(writer.token), p.id)
  const clear = await edit.call('task_update', {
    task_id: follow.id, due_date: null, expected_revision: clearStart.revision, idempotency_key: randomUUID(),
  })
  await edit.close()
  assert.equal(clear.start_date, null)
  assert.equal(clear.due_date, null)
  assert.equal((await history()).length, 3)
  assert.deepEqual(await get(path(phase), owner), neighbour)
  const final = row(await board(), follow)
  assert.equal(final.status, follow.status)
  assert.equal(final.sprint_id, sprint.id)
  assert.deepEqual(final.blocked_by_ids, row(expected, follow).blocked_by_ids)
  console.log('A11 OK: date validation, concurrent writes, history, clearing via CLI and MCP')
})
