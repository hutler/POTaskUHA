// A3. Each run gets two projects, two teams, a member, and a fresh TLS root.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { get as httpsGet } from 'node:https'
import { createInterface } from 'node:readline'
import { address, ca, children, startServer, stopChild, cli, del, get, mcp, patch, post, remote, tokenFile, withProject } from './e2e.mjs'

async function subscribe(base, token, last) {
  const headers = { Accept: 'text/event-stream', Authorization: 'Bearer ' + token }
  if (last !== undefined) headers['Last-Event-ID'] = String(last)
  const stream = await new Promise((resolve, reject) => {
    httpsGet('https://' + address + '/api/v1' + base + '/events', { ca, headers, agent: false }, resolve).on('error', reject)
  })
  assert.equal(stream.statusCode, 200)
  assert.match(stream.headers['content-type'], /^text\/event-stream/)
  stream.setTimeout(8000, () => stream.destroy(new Error('SSE timeout')))
  const lines = createInterface({ input: stream })[Symbol.asyncIterator]()
  async function next() {
    const event = { event: 'message' }
    for (;;) {
      const { value, done } = await lines.next()
      if (done) return null
      if (!value && event.data) return event
      const m = value.match(/^(id|event|data): *(.*)$/)
      if (m) event[m[1]] = m[2]
    }
  }
  return { next, close: () => stream.destroy() }
}

const ids = result => result.items.map(t => t.id)
await withProject(async ({ owner, file, editor, p, base, noAccess }) => {
  const call = (action, input, auth = file) => cli([...remote(auth), '--project', p.id, ...action.split('.')], input)
  const [a, b] = (await get(base + '/teams', owner)).items
  const version = call('version.create', { name: 'Tide RC' }).name
  const create = input => post(base + '/tasks', owner, input)
  const epics = await Promise.all(['Маяк', 'Волны'].map(title => create({ title, type: 'epic' })))
  const work = []
  for (let i = 0; i < 24; ++i) {
    const team = i < 10 || i >= 18 ? a : b
    work.push(await create({ title: 'Побережье ' + i, description: 'Harbour fog',
      team_id: team.id, version, parent_id: epics[+(team === b)].id }))
  }
  const subtasks = await Promise.all(work.slice(0, 4).map(t => create({ type: 'subtask', title: 'Звук', parent_id: t.id })))
  const make = (name, team) => call('sprint.create', { name, team_id: team.id })
  const sa = [make('Свет I', a), make('Свет II', a)]
  const sb = make('Звук I', b)
  const sprint = s => base + '/sprints/' + s.id
  const preview = s => get(sprint(s) + '/preview', owner)
  const start = s => post(sprint(s) + '/start', owner, {}, { revision: s.revision })
  const started = await Promise.allSettled(sa.map(start))
  assert.equal(started.filter(v => v.status === 'fulfilled').length, 1)
  assert.match(started.find(v => v.status === 'rejected').reason.message, /409 sprint_conflict/)
  const active = started.find(v => v.status === 'fulfilled').value
  const next = sa.find(s => s.id !== active.id)
  await start(sb)
  const task = t => base + '/tasks/' + t.id
  const board = (query = '') => get(base + '/board' + query, owner)
  let revision = (await board()).revision
  for (const [i, t] of work.slice(0, 18).entries()) {
    const moveKey = randomUUID()
    const moved = await post(task(t) + '/move', owner, { sprint_id: i < 10 ? active.id : sb.id }, { revision, key: moveKey })
    if (!i) await post(task(t) + '/move', owner, { sprint_id: next.id }, { revision, key: moveKey, fail: 'idempotency_conflict' })
    revision = moved.board_revision
  }
  const backlog = () => board('?sprint=backlog')
  assert.deepEqual(ids(await backlog()), work.slice(18).map(t => t.id))
  assert.equal((await preview(active)).total, 10)
  assert.equal((await preview(sb)).total, 8)
  const done = t => post(task(t) + '/transitions', owner, { status: 'done' }, { revision: t.revision })
  for (const t of [...subtasks, ...work.slice(0, 7)]) await done(t)
  const before = await preview(active)
  assert.deepEqual([before.done, before.total - before.done], [7, 3])
  assert.deepEqual(await preview(active), before)
  const close = { sprint_id: active.id, target_sprint_id: next.id, expected_revision: before.revision, idempotency_key: randomUUID() }
  const result = call('sprint.close', close)
  assert.equal(result.status, 'closed')
  assert.deepEqual(call('sprint.close', close), result)
  assert.deepEqual(ids(await preview(next)), work.slice(7, 10).map(t => t.id))
  assert.equal((await preview(sb)).total, 8)
  assert.equal((await backlog()).total, 6)
  assert.deepEqual((await preview(active)).items, before.items)
  console.log('A3: A 10 → 7 done + 3 carried, B 8, backlog 6, snapshot 10')

  const agent = await post(base + '/agents', owner, { name: 'Planning', scopes: ['board.get', 'task.search', 'sprint.preview'] })
  const reader = await mcp(tokenFile(agent.token), p.id)
  const query = { sprint: sb.id, version, blocked: false, q: 'ПОБЕРЕЖЬЕ', sort: 'newest' }
  const suffix = '?' + new URLSearchParams(query)
  const expected = ids(await board(suffix))
  assert.deepEqual(expected, work.slice(10, 18).reverse().map(t => t.id))
  assert.deepEqual(ids(await get(base + '/search' + suffix, owner)), expected)
  assert.deepEqual(ids(call('task.search', query)), expected)
  for (const name of ['board_get', 'task_search']) assert.deepEqual(ids(await reader.call(name, query)), expected)
  assert.deepEqual((await reader.call('sprint_preview', { sprint_id: active.id })).items, before.items)
  await reader.call('task_move', {}, true)
  assert.equal((await board('?q=harbour')).total, 24)
  assert.equal(ids(await board('?q=' + work.at(-1).key.toLowerCase()))[0], work.at(-1).id)
  const page = await board(suffix + '&limit=3')
  assert(page.next_cursor)
  await get(base + '/board' + suffix + '&limit=3&cursor=' + page.next_cursor, editor.token, { fail: 'cursor_expired', status: 410 })
  const pages = ids(page)
  let cursor = page.next_cursor
  while (cursor) {
    const part = call('task.search', { ...query, limit: 3, cursor })
    pages.push(...ids(part))
    cursor = part.next_cursor
    assert(pages.length <= expected.length)
  }
  assert.deepEqual(pages, expected)
  const personal = call('filter.create', { name: 'Моя проверка', query })
  await get(base + '/board?filter_id=' + personal.id, editor.token, { fail: true })
  await patch(base + '/filters/' + personal.id, editor.token, { name: 'Изменён' }, personal.revision, { fail: true })
  await get(noAccess + '/board', editor.token, { fail: 'not_found' })
  await get(noAccess + '/events', editor.token, { fail: 'not_found' })
  await del(base + '/agents/' + agent.agent_id, owner)
  await reader.call('task_search', {}, true)
  await reader.close()

  const first = await subscribe(base, editor.token)
  const ready = await first.next()
  assert.equal(ready.event, 'ready')
  first.close()
  const t = work[7]
  const moved = await post(task(t) + '/move', owner, { status: 'in_progress', task_revision: t.revision }, { revision: (await board()).revision })
  const assigned = await patch(task(t), owner, { assignee_id: editor.user_id }, moved.revision)
  const key = randomUUID()
  const mention = () => post(task(t) + '/comments', owner, { body: '@developer, проверь @developer' }, { key })
  const comment = await mention()
  assert.deepEqual(await mention(), comment)
  await patch(task(t) + '/comments/' + comment.id, owner, { body: '@developer, проверь свет' }, comment.revision)
  await patch(task(t), owner, { assignee_id: editor.user_id }, assigned.revision)
  const second = await subscribe(base, editor.token, ready.id)
  const replay = []
  for (;;) {
    const event = await second.next()
    if (event.event === 'ready') break
    const data = JSON.parse(event.data)
    assert.equal(+event.id, data.sequence)
    assert.equal(data.sequence, +ready.id + replay.length + 1)
    replay.push(data.kind)
  }
  assert.deepEqual(replay, ['task.transition', 'task.move', 'task.update', 'comment.add', 'comment.update', 'task.update'])
  assert.deepEqual((await preview(active)).items, before.items)
  assert.deepEqual(ids(await board('?status=in_progress&assignee=' + editor.user_id)), [t.id])
  const inbox = () => call('inbox.list', {}, editor.file)
  const notices = inbox()
  assert.equal(notices.unread, 2)
  assert.deepEqual(notices.items.map(n => n.kind), ['mentioned', 'assigned'])
  assert.deepEqual(inbox(), notices)
  const worker = await post(base + '/agents', owner, {
    name: 'Inbox reader', scopes: ['inbox.list', 'assignment.claim', 'assignment.submit']
  })
  const workerClient = await mcp(tokenFile(worker.token), p.id)
  assert.deepEqual((await workerClient.call('inbox_list')).items, [])
  const job = await post(task(t) + '/assignments', owner, { agent_id: worker.agent_id, goal: 'Проверить срок' })
  assert.deepEqual(ids(await workerClient.call('inbox_list')), [job.id])
  await workerClient.close()
  assert.deepEqual(inbox(), notices)
  const read = base + '/notifications/' + notices.items[0].id + '/read'
  await post(read, owner, {}, { fail: 'not_found' })
  await post(read, editor.token, {})
  assert.equal(inbox().unread, 1)
  const expired = await subscribe(base, editor.token, 999999)
  assert.equal((await expired.next()).event, 'resync_required')
  expired.close()
  for (const kind of ['agent.create', 'assignment.create']) {
    assert.equal(JSON.parse((await second.next()).data).kind, kind)
  }
  await del(base + '/members/' + editor.user_id, owner)
  assert.equal((await second.next()).event, 'access_revoked')
  assert.equal(await second.next(), null)
  second.close()
  await get(base + '/events', editor.token, { fail: 'not_found' })
  const bPreview = await preview(sb)
  const bClosed = await post(sprint(sb) + '/close', owner, {}, { revision: bPreview.revision })
  assert.equal(bClosed.status, 'closed')
  assert.equal((await backlog()).total, 14)
  const last = work[23]
  await post(task(last) + '/move', owner, { before_id: work[18].id }, { revision: (await board()).revision })
  const order = ids(await backlog())
  assert.equal(order[0], last.id)
  assert.equal(children.size, 1)
  await stopChild([...children][0])
  await startServer()
  assert.deepEqual(ids(await backlog()), order)
  assert.deepEqual((await preview(active)).items, before.items)
  assert.deepEqual((await preview(sb)).items, bPreview.items)
  console.log('A3 OK: order after restart, CLI/MCP, ACL, reconnect, single delivery, resync, revocation')
})
