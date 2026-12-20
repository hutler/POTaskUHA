// T103. Run only on a fresh fixture created by withProject. No existing
// installation, credentials, connector profile or network service is used.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  address, ca, cli, del, get, local, mcp, patch, post, remote, root, send, temp, tokenFile, withProject,
} from './e2e.mjs'

const filename = process.argv[2]
assert(filename, 'usage: node tests/audit.mjs PATH_TO_POTASK')
const binaryHash = async () => {
  const sha = createHash('sha256')
  for await (const chunk of createReadStream(resolve(filename))) sha.update(chunk)
  return sha.digest('hex')
}
const sha256 = await binaryHash()
const forbidden = { status: 403, fail: 'forbidden' }
const missing = { status: 404, fail: 'not_found' }
const unauthorized = { status: 401, fail: 'unauthenticated' }
const invalid = { status: 400, fail: 'invalid_input' }
const archived = { status: 409, fail: 'project_archived' }
const collision = { status: 409, fail: 'idempotency_conflict' }
const repeat = operation => Promise.all(Array.from({ length: 12 }, operation))
const stamp = randomUUID()
const privateValues = [stamp]
function clean(value) {
  const text = JSON.stringify(value)
  assert(!privateValues.some(marker => text.includes(marker)), 'private fixture value in response')
}

async function subscription(base, token) {
  const headers = { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' }
  const stream = await new Promise((ok, reject) => {
    httpsGet('https://' + address + '/api/v1' + base + '/events',
      { ca, headers, agent: false }, ok).on('error', reject)
  })
  assert.equal(stream.statusCode, 200)
  stream.setTimeout(15000, () => stream.destroy(new Error('SSE timeout')))
  const lines = createInterface({ input: stream })[Symbol.asyncIterator]()
  async function next() {
    let name = 'message'
    for (;;) {
      const { done, value } = await lines.next()
      if (done) return null
      clean(value)
      if (value.startsWith('event:')) name = value.slice(6).trim()
      if (value.startsWith('data:')) return name
    }
  }
  return { next, close: () => stream.destroy() }
}

await withProject(async ({ p, owner, editor, base, noAccess }) => {
  const tasks = base + '/tasks'
  const otherId = noAccess.split('/').at(-1)
  const project = async () => (await get('/projects', owner)).items.find(v => v.id === p.id)
  const capabilities = async token => new Set((await get('/capabilities?project_id=' + p.id, token)).operations)
  const invite = async (username, role) => {
    const { code } = await post(base + '/members', owner, { username, role })
    const password = randomUUID()
    const auth = await post('/auth/activate', null, { username, password, code })
    privateValues.push(code, password, auth.token)
    return { ...auth, file: tokenFile(auth.token) }
  }
  privateValues.push(owner, editor.token)
  const viewer = await invite('readonly', 'viewer')
  const planner = await invite('producer', 'planner')
  const qa = await invite('tester', 'qa')
  const deputy = await invite('delegate', 'owner')
  const roles = [
    [owner, 'owner'], [editor.token, 'member'], [viewer.token, 'viewer'],
    [planner.token, 'planner'], [qa.token, 'qa'],
  ]
  for (const [token, role] of roles) {
    const allowed = await capabilities(token)
    for (const op of ['task.get', 'board.get', 'task.search', 'event.read', 'attachment.get']) {
      assert(allowed.has(op), role + ' missing ' + op)
    }
    for (const op of ['agent.create', 'member.add', 'extension.apply', 'connection.sync', 'import.plan', 'project.update']) {
      assert.equal(allowed.has(op), role === 'owner', role + ' ' + op)
    }
    assert.equal(allowed.has('team.create'), ['planner', 'owner'].includes(role))
    assert.equal(allowed.has('qa.verdict'), role === 'qa')
    assert.equal(allowed.has('task.update'), role !== 'viewer')
    assert(!allowed.has('assignment.claim'))
  }
  const preview = { source: 'jira', csv: 'Issue id,Issue key,Summary\n11,OLD-11,Light', mapping: {} }
  const imports = base + '/imports'
  const plan = await post(imports + '/plan', owner, preview)
  for (const [token] of roles.slice(1)) {
    await post(base + '/agents', token, { name: 'denied', scopes: ['task.get'] }, forbidden)
    await post(base + '/members', token, { username: 'other', role: 'owner' }, forbidden)
    await post(base + '/connections/sync', token, {}, forbidden)
    await get(base + '/extensions', token, forbidden)
    await post(imports + '/plan', token, preview, forbidden)
    await get(imports + '/' + plan.plan_id, token, forbidden)
    await post(imports + '/' + plan.plan_id + '/apply', token,
      { ...preview, confirmation: plan.confirmation }, forbidden)
    await patch(base, token, { archived: true }, (await project()).revision, forbidden)
  }
  assert.equal((await get(tasks, owner)).items.length, 0)
  await post(base + '/teams', planner.token, { name: 'Studio' })
  for (const user of [viewer, editor, qa]) await post(base + '/teams', user.token, { name: 'Denied' }, forbidden)
  await post(tasks, viewer.token, { title: 'Denied' }, forbidden)
  await post(base + '/agents', owner, { name: 'Denied', scopes: ['member.add'] }, forbidden)
  console.log('T103 OK · five human roles, restricted imports and administrative operations')

  const elsewhere = await post(noAccess + '/tasks', owner, { title: stamp })
  const otherCard = noAccess + '/tasks/' + elsewhere.id
  const alternateFile = await post(otherCard + '/attachments', owner, {
    name: 'private.txt', content_base64: Buffer.from(stamp).toString('base64'),
  })
  for (const path of ['/board', '/search', '/events', '/notifications', '/assignments', '/connections',
    '/extensions', '/tasks/' + elsewhere.id, '/tasks/' + elsewhere.id + '/history']) {
    clean(await get(noAccess + path, editor.token, missing))
  }
  for (const caller of [owner, editor.token]) {
    clean(await get(tasks + '/' + elsewhere.id, caller, missing))
    clean(await get(tasks + '/' + elsewhere.key, caller, missing))
    for (const endpoint of ['/board', '/search']) {
      const result = await get(base + endpoint + '?q=' + stamp, caller)
      clean(result)
      assert.equal(result.total, 0)
    }
  }
  await get(base + '/board?project_id=' + otherId, owner, invalid)
  await post(tasks, owner, { title: 'wrong', project_id: otherId }, invalid)
  await post(tasks, owner, { title: 'wrong', idempotency_key: randomUUID() }, invalid)
  await post(tasks, owner, { title: 'wrong' }, { ...invalid, key: null })
  assert.equal((await get(tasks, owner)).items.length, 0)

  const before = (await get(base + '/events', owner)).sequence
  const key = randomUUID()
  const original = { title: 'Lighting' }
  const requests = await repeat(() => post(tasks, editor.token, original, { key }))
  const first = requests[0]
  assert(requests.every(t => t.id === first.id && t.key === first.key && t.revision === first.revision))
  assert.equal((await get(tasks, owner)).items.length, 1)
  await post(tasks, editor.token, { title: 'Changed' }, { key, ...collision })
  const card = tasks + '/' + first.id
  await patch(card, owner, { task_id: elsewhere.id, title: 'wrong' }, first.revision, invalid)
  await patch(card, owner, { expected_revision: first.revision, title: 'wrong' }, first.revision, invalid)
  await patch(card, owner, { title: 'wrong' }, undefined, { fail: 'precondition_required', status: 428 })
  const saveKey = randomUUID()
  const save = title => patch(card, editor.token, { title }, first.revision, { key: saveKey })
  const changes = await repeat(() => save('Night lighting'))
  assert(changes.every(t => t.revision === first.revision + 1 && t.title === 'Night lighting'))
  await patch(card, editor.token, { title: 'Changed' }, first.revision, { key: saveKey, ...collision })
  const stale = await patch(card, owner, { title: 'Changed' }, first.revision,
    { fail: 'revision_conflict', status: 412 })
  assert.equal(stale.current_revision, first.revision + 1)
  const commentKey = randomUUID()
  const comments = await repeat(() => post(card + '/comments', owner, { body: '@developer check' }, { key: commentKey }))
  assert(comments.every(c => c.id === comments[0].id))
  const actions = ['task.create', 'task.update', 'comment.add']
  const history = (await get(card + '/history', owner)).items
  clean(history)
  assert.deepEqual(history.map(v => v.action), actions)
  const events = (await get(base + '/events?since=' + before, editor.token)).items
  clean(events)
  assert.deepEqual(events.map(v => v.kind), actions)
  const inbox = await get(base + '/notifications', editor.token)
  assert.equal(inbox.items.length, 1)
  await post(base + '/notifications/' + inbox.items[0].id + '/read', viewer.token, {}, missing)
  assert.equal((await get(base + '/notifications', editor.token)).unread, 1)
  assert.equal((await get(card, owner)).comments.length, 1)
  console.log('T103 OK · 36 requests, three committed effects, one mention, matching history and feed')

  const upload = { name: 'public.txt', content_base64: Buffer.from('public').toString('base64') }
  await post(card + '/attachments', viewer.token, upload, forbidden)
  const publicFile = await post(card + '/attachments', owner, upload)
  const download = card + '/attachments/' + publicFile.id
  const payload = await send('/api/v1' + download, { token: viewer.token })
  assert(payload.status === 200 && payload.bytes.toString() === 'public')
  for (const path of [otherCard, card]) {
    for (const query of ['', '?preview=true']) {
      clean(await get(path + '/attachments/' + alternateFile.id + query, editor.token, missing))
    }
  }
  await post(card + '/links', editor.token, { kind: 'blocks', target_id: elsewhere.id }, missing)
  await patch(card, viewer.token, { priority: 'high' }, first.revision + 1, forbidden)
  assert((await get(otherCard, owner)).title === stamp)
  console.log('T103 OK · project boundaries in cards, search, attachments, links, inbox and events')

  const scopes = ['task.get', 'task.history', 'task.search', 'task.create']
  const agentKey = randomUUID()
  const issue = () => post(base + '/agents', deputy.token, { name: 'Writer', scopes }, { key: agentKey })
  const agent = await issue()
  assert(agent.token && !(await issue()).token)
  const agentFile = tokenFile(agent.token)
  privateValues.push(agent.token)
  const rpc = await mcp(agentFile, p.id)
  const readCLI = err => cli([...remote(agentFile), '--project', p.id, 'task', 'get', '--task', first.key], undefined, err)
  const readMCP = deny => rpc.call('task_get', { task_id: first.key }, deny)
  const readAgent = async () => {
    for (const fetch of [get(card, agent.token), readMCP(), readCLI()]) {
      const response = await fetch
      clean(response)
      assert.equal(response.id, first.id)
    }
  }
  await readAgent()
  clean(await get(noAccess + '/tasks/' + elsewhere.id, agent.token, missing))
  clean(await get(download, agent.token, forbidden))
  await post(base + '/connections/sync', agent.token, {}, forbidden)
  await get(base + '/events', agent.token, forbidden)
  await get(base + '/extensions', agent.token, forbidden)
  await get(imports + '/' + plan.plan_id, agent.token, forbidden)
  const agentWriteKey = randomUUID()
  const agentWrite = options => post(tasks, agent.token, { title: 'Agent draft' }, { key: agentWriteKey, ...options })
  await agentWrite()
  await post(base + '/members', owner, { username: 'delegate', role: 'viewer' })
  assert(!(await capabilities(agent.token)).has('task.create'))
  await agentWrite(forbidden)
  await rpc.call('task_create', { title: 'Blocked', idempotency_key: randomUUID() }, true)
  await readAgent()
  await post(base + '/members', owner, { username: 'delegate', role: 'owner' })
  assert((await capabilities(agent.token)).has('task.create'))
  const revision = (await project()).revision
  const frozen = await patch(base, owner, { archived: true }, revision)
  const archivedRights = await capabilities(agent.token)
  assert(archivedRights.has('task.get') && !archivedRights.has('task.create'))
  await readAgent()
  await post(tasks, agent.token, { title: 'Blocked' }, archived)
  await post(tasks, editor.token, { title: 'Blocked' }, archived)
  await post(card + '/comments', editor.token, { body: 'Blocked' }, archived)
  await post(card + '/assignments', owner, { goal: 'Blocked' }, archived)
  await post(base + '/connections/sync', owner, {}, archived)
  await post(imports + '/plan', owner, preview, archived)
  await rpc.call('task_create', { title: 'Blocked', idempotency_key: randomUUID() }, true)
  assert.equal((await get(tasks, owner)).items.length, 2)
  const stream = await subscription(base, deputy.token)
  try {
    assert.equal(await stream.next(), 'ready')
    await del(base + '/members/' + deputy.user_id, owner)
    assert.equal(await stream.next(), 'access_revoked')
    assert.equal(await stream.next(), null)
  } finally { stream.close() }
  await get(card, deputy.token, missing)
  await get(base + '/events', deputy.token, missing)
  cli([...remote(deputy.file), '--project', p.id, '--task', first.key, 'task', 'get'], undefined, 'not_found')
  await agentWrite(unauthorized)
  await get(card, agent.token, unauthorized)
  readCLI('unauthenticated')
  await readMCP(true)
  await patch(base, owner, { archived: false }, frozen.revision)
  await post(base + '/members', owner, { username: 'delegate', role: 'owner' })
  await get(card, agent.token, unauthorized)
  await readMCP(true)
  await rpc.close()
  assert.equal((await get(tasks, owner)).items.length, 2)
  await post(tasks, editor.token, { title: 'Resumed' })
  console.log('T103 OK · archived reads, blocked writes, role changes and revocation on HTTP, SSE, CLI and MCP')

  const short = await post(base + '/agents', owner, { name: 'Short', scopes: ['task.get'], ttl_seconds: 2 })
  const shortFile = tokenFile(short.token)
  privateValues.push(short.token)
  await get(card, short.token)
  await delay(2150)
  await get(card, short.token, unauthorized)
  cli([...remote(shortFile), '--project', p.id, '--task', first.key, 'task', 'get'], undefined, 'unauthenticated')
  console.log('T103 OK · short-lived agent session expired')

  const reportPath = join(temp, 'support.json')
  const summary = cli([...local(), '--out', reportPath, 'support'])
  const saved = JSON.parse(readFileSync(reportPath, 'utf8'))
  privateValues.push(root, p.id, otherId, first.id, elsewhere.id, viewer.user_id, editor.user_id,
    'Night lighting', '@developer check', 'Agent draft', 'private.txt', 'BEGIN PRIVATE KEY')
  clean(summary)
  clean(saved)
  assert.deepEqual(summary, saved)
  assert(summary.queue && summary.schema === summary.expected_schema)
  console.log('T103 OK · clean local support output and file')
})
assert.equal(await binaryHash(), sha256, 'binary changed while testing')
console.log('T103 PASS ' + process.platform + ' ' + process.arch + ' sha256=' + sha256)
