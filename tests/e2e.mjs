// Run against the standalone binary. Everything, including trust roots and
// tokens, lives in a fresh temporary directory. Never use development data.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

let binary = resolve(process.argv[2] || (process.platform === 'win32' ? 'target/debug/potask.exe' : 'target/debug/potask'))
let temp, root, other, cert, secret
const children = new Set()
let address, server, ca
const password = randomUUID()
const privateFields = new Set([password])

export function guardSecret(value) {
  assert(typeof value === 'string' && value.length > 0)
  privateFields.add(value)
}

function checkLogs(text) {
  for (const value of privateFields) {
    assert(!text.includes(value), 'A secret was found in the process output')
  }
}

function cli(args, input, failure) {
  const cmd = ['--json', ...(input ? ['--input', '-'] : []), ...args]
  const result = spawnSync(binary, cmd, {
    cwd: temp, timeout: 20000, input: JSON.stringify(input), encoding: 'utf8',
  })
  if (result.error) throw result.error
  checkLogs(result.stdout + result.stderr)
  const name = args.at(-1)
  assert(result.stdout.trim().startsWith('{'), name + ' missing JSON output')
  const answer = JSON.parse(result.stdout)
  assert.equal(answer.schema_version, 1)
  if (failure) {
    assert(result.status > 0, name + ' must fail')
    assert(answer.error, name)
    if (failure !== true) assert.equal(answer.error.code, failure)
    return answer.error
  }
  assert.equal(result.status, 0, name + ' ' + answer.error?.code)
  return answer.data
}

function startChild(args) {
  const proc = spawn(binary, args, {
    cwd: temp,
    env: { ...process.env, POTASK_PROJECT_QUOTA_BYTES: '102400' },
  })
  let stderr = ''
  proc.stderr.on('data', chunk => { stderr += chunk })
  proc.status = () => {
    checkLogs(stderr)
    return proc.exitCode
  }
  children.add(proc)
  return proc
}

async function stopChild(proc) {
  if (proc.exitCode === null && proc.signalCode === null) {
    const exit = once(proc, 'exit')
    proc.kill('SIGKILL')
    await exit
  }
  children.delete(proc)
  proc.status()
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const result = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return '127.0.0.1:' + result
}

function send(path, { method = 'GET', token, body, revision, key, headers, trust = ca, abort = false } = {}) {
  const opts = { ...headers }
  if (body) opts['Content-Type'] = 'application/json'
  if (token) opts.Authorization = 'Bearer ' + token
  if (revision !== undefined) opts['If-Match'] = '"' + revision + '"'
  if (method !== 'GET' && key !== null) opts['Idempotency-Key'] = key || randomUUID()
  return new Promise((resolve, reject) => {
    const req = request('https://' + address + path, {
      method, ca: trust, headers: opts, agent: false, timeout: 25000,
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({
        headers: res.headers, status: res.statusCode, bytes: Buffer.concat(chunks),
      }))
    })
    req.on('timeout', () => req.destroy(new Error('HTTP timeout: ' + method + ' ' + path)))
    req.on('error', reject)
    if (abort) {
      req.write('{"name":"incomplete.bin","content_base64":"', () => {
        req.destroy()
        resolve()
      })
    } else req.end(JSON.stringify(body))
  })
}

async function api(method, path, token, body, options = {}) {
  const response = await send('/api/v1' + path, { method, token, body, ...options })
  const result = JSON.parse(response.bytes)
  assert.equal(result.schema_version, 1)
  assert(result.request_id)
  const { status } = response
  const label = method + ' ' + path + ' → ' + status + ' ' + (result.error?.code || '')
  if (options.fail) {
    assert(status >= 400 && (status < 500 || status === options.status) && result.error?.code, label)
    if (options.fail !== true) assert.equal(result.error.code, options.fail, label)
    if (options.status) assert.equal(status, options.status, label)
    return result.error
  }
  assert(status === 200 || status === 201, label)
  return result.data
}
const get = (path, token, opts) => api('GET', path, token, undefined, opts)
const post = (path, token, body, opts) => api('POST', path, token, body, opts)
const patch = (path, token, body, revision, opts) => api('PATCH', path, token, body, { revision, ...opts })
const del = (path, token, opts) => api('DELETE', path, token, undefined, opts)
const remote = (file, pem = cert) => ['--server', 'https://' + address, '--ca', pem, '--token-file', file]
const local = (dir = root) => ['--listen', address, '--data-dir', dir]
function tokenFile(token) {
  assert(token?.length > 20)
  guardSecret(token)
  const file = join(temp, randomUUID() + '.token')
  writeFileSync(file, token, { mode: 0o600 })
  return file
}

async function startServer(dir = root) {
  ca = readFileSync(join(dir, 'cert.pem'))
  server = startChild([...local(dir), 'serve'])
  server.stdout.resume()
  for (let retry = 0; retry < 100; ++retry) {
    assert.equal(server.status(), null, 'serve exited prematurely')
    try {
      const page = await send('/')
      assert.equal(page.status, 200)
      assert.match(page.bytes.toString(), /<html/i)
      return
    } catch (e) {
      if (!['ECONNREFUSED', 'ECONNRESET'].includes(e.code)) throw e
      await delay(80)
    }
  }
  assert.fail('serve readiness timeout')
}

async function mcp(file, project) {
  const proc = startChild([...remote(file), '--project', project, 'mcp'])
  const reader = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let seq = 0
  async function rpc(method, params = {}) {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n')
    let timer
    try {
      const { value, done } = await Promise.race([
        reader.next(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MCP timeout')), 15000) }),
      ])
      assert.equal(done, false, 'MCP closed')
      checkLogs(value)
      const msg = JSON.parse(value)
      assert.equal(msg.jsonrpc, '2.0')
      assert.equal(msg.id, seq)
      return msg
    } finally { clearTimeout(timer) }
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'potask-e2e', version: '1' } })
  assert(init.result?.capabilities?.tools)
  proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  return {
    list: async () => (await rpc('tools/list')).result.tools.map(t => t.name),
    async call(name, args = {}, denied = false) {
      const msg = await rpc('tools/call', { name, arguments: args })
      if (denied) {
        assert(msg.error || msg.result?.isError, name + ' must be denied')
        return
      }
      assert(!msg.error && !msg.result.isError, name + ' failed')
      const data = msg.result.structuredContent
      assert.equal(data.schema_version, 1)
      return data.data
    },
    close: () => stopChild(proc),
  }
}

async function onboarding() {
  address = await freePort()
  cli([...local(), 'doctor'], undefined, 'not_initialized')
  const first = cli([...local(), 'init'])
  assert.equal(first.status, 'initialized')
  ca = readFileSync(cert)
  const code = readFileSync(secret, 'utf8').trim()
  privateFields.add(code)
  const partial = join(temp, 'partial')
  mkdirSync(partial)
  writeFileSync(join(partial, 'cert.pem'), ca)
  for (const command of ['init', 'doctor']) cli([...local(partial), command], undefined, 'incomplete_installation')
  assert.deepEqual(readFileSync(join(partial, 'cert.pem')), ca)
  const second = cli([...local(), 'init'])
  assert.equal(second.status, 'unchanged')
  assert(first.cert_pem_sha256 && first.cert_pem_sha256 === second.cert_pem_sha256)
  assert(readFileSync(secret, 'utf8').trim() === code)
  assert.equal(cli([...local(), 'doctor']).status, 'ready')
  cli([...local(other), 'init'])
  await startServer()
  cli([...local(), 'serve'], undefined, 'data_dir_busy')
  cli([...local(other), 'serve'], undefined, 'listen_unavailable')
  const auth = { code, username: 'admin', password }
  const file = join(temp, 'owner.token')
  const activated = cli(['--server', 'https://' + address, '--ca', cert, '--out', file, 'auth', 'activate'], auth)
  assert(!activated.token)
  const owner = readFileSync(file, 'utf8').trim()
  privateFields.add(owner)
  await post('/auth/activate', null, auth, { fail: true })
  const identity = await get('/whoami', owner)
  assert(identity.admin && identity.kind === 'human' && identity.username === auth.username)
  assert.deepEqual(cli([...remote(file), 'whoami']), identity)
  const wrongCA = join(other, 'cert.pem')
  await assert.rejects(send('/api/v1/whoami', { trust: readFileSync(wrongCA) }), /certificate|self.signed/i)
  cli([...remote(file, wrongCA), 'whoami'], undefined, true)

  const p = await post('/projects', owner, { key: 'TIDE', name: 'Маяк' })
  const p2 = await post('/projects', owner, { key: 'OTHER', name: 'Restricted' })
  const base = '/projects/' + p.id
  const team = await post(base + '/teams', owner, { name: 'Свет' })
  await post(base + '/teams', owner, { name: 'Звук' })
  await del(base + '/members/' + identity.user_id, owner, { fail: true })
  const archived = await patch(base, owner, { archived: true }, p.revision)
  assert.equal(archived.archived, true)
  await post(base + '/teams', owner, { name: 'Не создана' }, { fail: true })
  await patch(base, owner, { archived: false }, archived.revision)

  const member = async (username, role) => {
    const invite = await post(base + '/members', owner, { username, role, team_id: team.id })
    assert(invite.code)
    privateFields.add(invite.code)
    const credentials = { username, password, code: invite.code }
    const session = await post('/auth/activate', null, credentials)
    await post('/auth/activate', null, credentials, { fail: true })
    return { ...session, file: tokenFile(session.token) }
  }
  const viewer = await member('visitor', 'viewer')
  const editor = await member('developer', 'member')
  const noAccess = '/projects/' + p2.id
  const projects = (await get('/projects', viewer.token)).items
  assert.deepEqual(projects.map(item => item.id), [p.id])
  await get(noAccess + '/teams', viewer.token, { fail: 'not_found' })
  await post(base + '/teams', viewer.token, { name: 'Forbidden' }, { fail: true })
  const browser = { 'X-Potask': '1', Origin: 'https://' + address }
  const signedIn = await send('/api/v1/auth/login', {
    method: 'POST', headers: browser, body: { username: 'visitor', password },
  })
  assert.equal(signedIn.status, 200)
  assert(!JSON.parse(signedIn.bytes).data.token)
  const cookie = signedIn.headers['set-cookie'][0]
  for (const flag of ['Secure', 'HttpOnly', 'SameSite=Strict']) assert(cookie.includes(flag))
  const headers = { ...browser, Cookie: cookie.split(';')[0] }
  assert.equal((await get('/whoami', null, { headers })).user_id, viewer.user_id)
  await post('/auth/logout', null, {}, { headers: { ...headers, Origin: 'https://other.invalid' }, fail: 'forbidden' })

  const readOnly = await post(base + '/agents', owner, { name: 'Tide reader', scopes: ['task.get', 'task.history', 'team.list'] })
  const agentFile = tokenFile(readOnly.token)
  const client = await mcp(agentFile, p.id)
  const agent = await get('/whoami', readOnly.token)
  assert.equal(agent.kind, 'agent')
  assert.equal(agent.owner_id, identity.user_id)
  assert.deepEqual(await client.call('whoami'), agent)
  assert.deepEqual(cli([...remote(agentFile), 'whoami']), agent)
  const names = await client.list()
  assert(names.includes('task_get') && !names.includes('task_update') && !names.includes('member_add'))
  const capabilities = await get('/capabilities?project_id=' + p.id, readOnly.token)
  assert.deepEqual(await client.call('capabilities'), capabilities)
  assert(!capabilities.operations.includes('member.add'))
  await client.call('member_add', {}, true)
  await get(noAccess + '/teams', readOnly.token, { fail: 'not_found' })
  await del(base + '/members/' + viewer.user_id, owner)
  await get(base + '/teams', null, { headers, fail: true })
  await del(base + '/agents/' + readOnly.agent_id, owner)
  await client.call('whoami', {}, true)
  await client.close()
  await stopChild(server)
  await startServer()
  await get('/whoami', readOnly.token, { fail: 'unauthenticated' })
  cli([...remote(agentFile), 'whoami'], undefined, 'unauthenticated')
  await get(base + '/teams', viewer.token, { fail: true })
  assert.equal((await get(base + '/teams', editor.token)).items.length, 2)
  console.log('A1 OK: init, doctor, TLS, locks, isolation, revocation after restart, CLI/HTTP/MCP')
  return { owner, file, editor, p, base, noAccess }
}

async function collaboration({ owner, file, editor, p, base, noAccess }) {
  const tasks = base + '/tasks'
  const clients = [owner, editor.token]
  const creates = Array.from({ length: 100 }, (_, i) => ({
    actor: clients[i % 2], body: { title: 'Карточка ' + i }, key: randomUUID(),
  }))
  const create = ({ actor, body, key }) => post(tasks, actor, body, { key })
  const results = await Promise.all(creates.map(create))
  assert.equal(new Set(results.map(t => t.key)).size, 100)
  assert.equal(new Set(results.map(t => t.id)).size, 100)
  assert.deepEqual(await Promise.all(creates.slice(0, 10).map(create)), results.slice(0, 10))
  await post(tasks, owner, { title: 'Duplicate ID' }, {
    key: creates[0].key, fail: 'idempotency_conflict', status: 409,
  })
  assert.equal((await get(tasks, owner)).items.length, 100)
  console.log('A2: 100 unique cards, 10 replays, one key collision OK')

  const [first, blocker, third] = results
  const path = t => tasks + '/' + t.id
  const card = path(first)
  const history = () => get(card + '/history', owner).then(r => r.items)
  assert.equal((await history()).length, 1)
  const writes = await Promise.all(clients.map((token, i) => send('/api/v1' + card, {
    method: 'PATCH', token, body: { title: 'Правка ' + i }, revision: first.revision,
  })))
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 412])
  const latest = await get(card, owner)
  assert.equal(latest.revision, first.revision + 1)
  assert.equal(latest.title, 'Правка ' + writes.findIndex(r => r.status === 200))
  const conflict = JSON.parse(writes.find(r => r.status === 412).bytes).error
  assert.equal(conflict.code, 'revision_conflict')
  assert.equal(conflict.current_revision, latest.revision)
  const comments = await Promise.all(clients.map((token, i) => post(card + '/comments', token, { body: 'Комментарий ' + i })))
  const commentPath = card + '/comments/' + comments[0].id
  await patch(commentPath, editor.token, { body: 'Wrong user' }, comments[0].revision, { fail: 'forbidden' })
  await patch(commentPath, owner, { body: '<b>Изменённый текст</b>' }, comments[0].revision)
  const byKey = await get(tasks + '/' + first.key, editor.token)
  assert.equal(byKey.id, first.id)
  assert.deepEqual(byKey.comments.map(c => c.body).sort(), ['<b>Изменённый текст</b>', 'Комментарий 1'])
  assert((await history()).length >= 5)
  console.log('A2: concurrent edits, comments, history OK')

  const createType = (type, parent, opts) => post(tasks, owner, { title: 'Тест ' + type, type, parent_id: parent?.id }, opts)
  const epic = await createType('epic')
  const story = await createType('story', epic)
  const sub = await createType('subtask', story)
  await createType('subtask', sub, { fail: true })
  await patch(card, owner, { parent_id: first.id }, latest.revision, { fail: true })
  const change = async (target, status, reason, opts) => {
    const current = await get(path(target), owner)
    return post(path(target) + '/transitions', owner, { status, reason }, { revision: current.revision, ...opts })
  }
  await change(story, 'done', undefined, { fail: 'task_blocked' })
  const otherTask = await post(noAccess + '/tasks', owner, { title: 'private' })
  const block = (from, to, opts) => post(path(from) + '/links', owner, { kind: 'blocks', target_id: to.id }, opts)
  await block(first, otherTask, { fail: true })
  await block(first, first, { fail: true })
  await block(blocker, first)
  await block(first, third)
  await block(third, blocker, { fail: 'dependency_cycle' })
  const current = await get(card, owner)
  assert(current.links.some(l => l.target_id === blocker.id && l.kind === 'blocked_by'))
  const blocked = await patch(card, owner, { block_reason: 'ожидаем QA' }, current.revision)
  assert(blocked.blocked && blocked.status === 'todo')
  await change(first, 'done', undefined, { fail: 'task_blocked' })
  await patch(card, owner, { block_reason: null }, blocked.revision)
  assert.equal((await get(card, owner)).blocked, true)
  await change(blocker, 'done')
  assert.equal((await get(card, owner)).blocked, false)
  await change(blocker, 'in_progress', undefined, { fail: 'invalid_transition' })
  await change(blocker, 'in_progress', 'Нужна новая проверка')
  assert.equal((await get(card, owner)).blocked, true)
  const bug = await post(tasks, owner, { title: 'Вылет', type: 'bug', qa_required: true })
  await change(bug, 'done', undefined, { fail: 'qa_required' })
  console.log('A2: hierarchy, blockers, reopening and QA gate OK')

  const files = card + '/attachments'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const photo = await post(files, owner, { name: 'Маяк.png', content_base64: png })
  assert.equal(photo.preview, true)
  const preview = await send('/api/v1' + files + '/' + photo.id + '?preview=true', { token: owner })
  assert.equal(preview.headers['content-type'], 'image/png')
  assert(preview.bytes.subarray(0, 8).equals(Buffer.from(png, 'base64').subarray(0, 8)))
  const raw = Buffer.from('текст с <разметкой>')
  const upload = await post(files, owner, { name: 'text.html', content_base64: raw.toString('base64') })
  assert.equal(upload.preview, false)
  const filePath = files + '/' + upload.id
  const downloaded = await send('/api/v1' + filePath, { token: editor.token })
  assert.equal(downloaded.headers['content-disposition'], 'attachment')
  assert.deepEqual(downloaded.bytes, raw)
  await get(noAccess + '/tasks/' + otherTask.id + '/attachments/' + upload.id, owner, { fail: 'not_found' })
  await get(noAccess + '/tasks/' + first.id + '/attachments/' + upload.id, editor.token, { fail: 'not_found' })
  await send('/api/v1' + files, { method: 'POST', token: owner, abort: true })
  await post(files, owner, { name: 'quota.bin', content_base64: Buffer.alloc(102400).toString('base64') }, { fail: 'quota_exceeded' })
  await post(files, owner, { name: 'large.bin', content_base64: Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64') }, { fail: 'payload_too_large', status: 413 })
  const stable = await get(card, owner)
  assert.equal(stable.attachments.length, 2)
  console.log('A2: preview, attachment isolation, interrupted and oversized uploads OK')

  const limited = await post(base + '/agents', owner, { name: 'Reviewer', scopes: ['task.get', 'task.history'] })
  const reader = await mcp(tokenFile(limited.token), p.id)
  const selection = ['--project', p.id, '--task', first.key]
  const cliCard = cli([...remote(file), ...selection, 'task', 'get'])
  const taskPreview = {
    project_id: p.id, project_key: p.key, task_id: stable.id, task_key: stable.key,
    title: stable.title, status: stable.status, revision: stable.revision,
  }
  assert.deepEqual(await get(card + '/preview', limited.token), taskPreview)
  assert.deepEqual(cli([...remote(file), ...selection, 'task', 'preview']), taskPreview)
  assert(!(await reader.list()).includes('task_preview'))
  await reader.call('task_preview', { task_id: first.id }, true)
  const mcpCard = await reader.call('task_get', { task_id: first.id })
  assert.deepEqual(cliCard, stable)
  assert.equal(mcpCard.id, stable.id)
  assert.equal(mcpCard.revision, stable.revision)
  assert.deepEqual((await reader.call('task_history', { task_id: first.id })).items, await history())
  await reader.call('task_update', { task_id: first.id, title: 'Forbidden' }, true)
  await reader.call('task_get', { task_id: otherTask.id, project_id: noAccess.split('/').at(-1) }, true)
  await patch(card, limited.token, { title: 'Forbidden' }, stable.revision, { fail: 'forbidden' })
  await del(base + '/agents/' + limited.agent_id, owner)
  await get(card + '/preview', limited.token, { fail: 'unauthenticated' })
  await reader.call('task_get', { task_id: first.id }, true)
  await reader.close()
  await stopChild(server)
  await startServer()
  assert.deepEqual(await get(card, owner), stable)
  assert.deepEqual(await create(creates[0]), first)
  assert.deepEqual((await send('/api/v1' + filePath, { token: owner })).bytes, raw)
  console.log('A2 OK: CLI/HTTP/MCP consistency, revocation and restart')
}

// One fixture per process at a time. Importing the module never starts a server.
async function withProject(test, previousBinary) {
  assert(!temp, 'An e2e fixture is already running')
  const original = binary
  temp = mkdtempSync(join(tmpdir(), 'potask-e2e-'))
  root = join(temp, 'server')
  other = join(temp, 'other')
  cert = join(root, 'cert.pem')
  secret = join(root, 'activation.txt')
  try {
    if (previousBinary) {
      // Only a disposable copy is ever updated. No installation or checkout is modified.
      const dir = join(temp, 'installed')
      mkdirSync(dir)
      binary = join(dir, process.platform === 'win32' ? 'potask.exe' : 'potask')
      copyFileSync(previousBinary, binary)
    }
    await test(await onboarding(), binary)
  } finally {
    binary = original
    for (const child of children) await stopChild(child)
    rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    temp = undefined
  }
}

export {
  withProject, get, post, patch, del, api, send, cli, remote, tokenFile, mcp,
  stopChild, startServer, children, server, address, ca, temp, root, cert, local, freePort,
}

if (import.meta.main ?? resolve(process.argv[1] || '.') === import.meta.filename) {
  await withProject(collaboration)
}
