// The tracker and both TLS endpoints are real. Only SHARillA's future bridge
// is simulated. This suite is never evidence for T147 or joint acceptance A14.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { createServer as tcpServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { verifyDrafts } from './knowledge-drafts.mjs'
import { checkPrivate, markers, submittedAttempt, verifyBrowserCache, verifyIsolation } from './knowledge-isolation.mjs'
import { verifyRollout } from './knowledge-rollout.mjs'
import {
  withProject, server, startServer, stopChild, cli, local, remote, get, post, patch, send, temp, root,
} from './e2e.mjs'

const read = file => readFileSync(new URL('../schemas/v1/' + file, import.meta.url))
const contract = JSON.parse(read('knowledge-bridge.json'))
const hidden = { fail: 'not_found' }
const offline = { fail: 'source_unavailable', status: 503 }

async function bind(listener) {
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  return listener.address().port
}

function identity(name) {
  const dir = join(temp, name)
  cli([...local(dir), 'init'])
  return { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) }
}

function callTracker(port, tls, frame) {
  return new Promise((resolve, reject) => {
    const req = request({
      ...tls, hostname: '127.0.0.1', port, agent: false, path: contract.endpoint, method: 'POST',
      headers: { 'Content-Type': 'application/json' }, timeout: 5000,
    }, res => {
      const parts = []
      res.on('data', chunk => parts.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200)
          assert.equal(res.headers['cache-control'], 'no-store')
          const answer = JSON.parse(Buffer.concat(parts))
          const { data, result, ...context } = answer
          const { data: ignored, ...sent } = frame
          assert.deepEqual(context, { ...sent, sender: frame.recipient, recipient: frame.sender })
          resolve({ result, data })
        } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('mTLS timeout')))
    req.on('error', reject)
    req.end(JSON.stringify(frame))
  })
}

await withProject(async ({ owner, editor, p, base }, binary) => {
  const pairing = base + '/knowledge/pairing'
  const task = await post(base + '/tasks', owner, { title: 'Bridge', description: 'private-marker' })
  const card = base + '/tasks/' + task.id
  const links = card + '/knowledge'
  const tracker = identity('tracker-bridge')
  const peer = identity('knowledge-bridge')
  const peerTls = { ...peer, ca: tracker.cert }
  const viewerInvite = await post(base + '/members', owner, { username: 'observer', role: 'viewer' })
  const viewer = await post('/auth/activate', null, { username: 'observer', password: randomUUID(), code: viewerInvite.code })
  const projects = async token => (await get('/projects', token)).items.find(item => item.id === p.id)
  assert(!('knowledge' in await projects(editor.token)))
  await get(pairing, editor.token, hidden)
  const probe = tcpServer()
  const inbound = await bind(probe)
  await new Promise(resolve => probe.close(resolve))
  const item = { link_id: 'doc', link_revision: 4, title: markers.title, mode: 'pinned', revision: 7 }
  const seen = new Map()
  const handoffs = new Map()
  const registry = new Map([[item.link_id, item]])
  const drafts = { enabled: false }
  let mode = 'ok', calls = 0, pending, release
  let editorBinding, viewerBinding
  const peerServer = createServer({ ...peerTls, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    assert(req.socket.authorized)
    assert.equal(req.method, 'POST')
    assert.equal(req.url, contract.endpoint)
    assert(!req.headers.authorization && !req.headers.cookie)
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const raw = Buffer.concat(parts).toString()
    checkPrivate(raw, 'outgoing bridge request')
    assert(![editor.token, viewer.token, 'private-marker', task.title].some(marker => raw.includes(marker)))
    const { data, ...ctx } = JSON.parse(raw)
    assert.equal(ctx.sender, 'tide')
    assert.equal(ctx.recipient, 'studio')
    assert.equal(ctx.version, 1)
    assert.equal(ctx.project_id, p.id)
    assert.equal(ctx.space_id, 'qa')
    const reply = { ...ctx, sender: 'studio', recipient: 'tide', result: 'ok', data: {} }
    const fields = reply.data
    calls++
    if (ctx.op === 'capabilities') {
      assert.deepEqual(data, {})
      fields.operations = [...contract.knowledge.slice(1), 'pinned']
      if (drafts.enabled) fields.operations.push('drafts')
      if (mode === 'unknown') reply.version++
    } else {
      const { binding_id, generation, task_id } = data
      assert.equal(task_id, task.id)
      assert([editorBinding, viewerBinding].some(b => b?.binding_id === binding_id && b.generation === generation))
      Object.assign(fields, { binding_id, generation, task_id })
      if (mode === 'hold') {
        pending()
        await new Promise(resolve => { release = resolve })
      }
      if (mode === 'revoked' || mode === 'unavailable' ||
          (ctx.op === 'links.resolve' && binding_id === viewerBinding?.binding_id)) {
        reply.result = mode === 'revoked' ? mode : 'unavailable'
        reply.data = {}
      } else if (ctx.op === 'links.list') {
        fields.items = binding_id === viewerBinding?.binding_id || data.cursor ? [] : [...registry.values()]
        if (drafts.visible && fields.items.length) {
          assert.equal(data.include_drafts, true)
          fields.items = [{ ...item, draft: drafts.visible }]
        }
        fields.next_cursor = fields.items.length ? 'more' : null
        if (mode === 'extra') fields.items = [{ ...item, body: markers.body }]
        if (mode === 'wrong_task') fields.task_id = 'foreign'
        if (mode === 'wrong_peer') reply.sender = 'another'
        if (mode === 'version') fields.items = [{ ...item, revision: 0 }]
        if (mode === 'wrong_generation') fields.generation++
      } else if (ctx.op === 'links.resolve') {
        assert.equal(data.link_revision, 4)
        assert.equal(data.revision, 7)
        Object.assign(fields, {
          link_id: data.link_id, revision: mode === 'stale' ? 8 : 7, link_revision: data.link_revision,
          path: mode === 'redirect' ? '//another.invalid/' : '/integrations/potask/links/doc/7',
        })
        if (data.assignment_id) {
          fields.draft = drafts.visible
          fields.path += '/drafts/' + data.assignment_id
        }
      } else {
        assert.equal(ctx.op, 'links.handoff')
        assert.equal(data.task_revision, task.revision)
        if (data.intent === 'unlink') {
          assert.equal(data.link_id, item.link_id)
          assert.equal(data.link_revision, item.link_revision)
        }
        if (!seen.has(data.idempotency_key)) seen.set(data.idempotency_key, randomUUID())
        fields.handoff_id = seen.get(data.idempotency_key)
        if (!handoffs.has(fields.handoff_id)) handoffs.set(fields.handoff_id, data)
        assert.deepEqual(handoffs.get(fields.handoff_id), data)
        fields.path = '/integrations/potask/handoffs/' + fields.handoff_id
        if (mode === 'drop') { req.socket.destroy(); return }
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(reply))
  })
  const port = await bind(peerServer)
  const config = {
    installation_id: 'tide', peer_id: 'studio', projects: { [p.id]: 'qa' }, epoch: 'one',
    web_origin: 'https://docs.invalid', origin: 'https://127.0.0.1:' + port, listen: '127.0.0.1:' + inbound,
  }
  const settings = join(root, 'sharilla.json')
  const peerCall = (op, data, extra) => callTracker(inbound, peerTls, {
    version: 1, sender: 'studio', recipient: 'tide', request_id: randomUUID(),
    project_id: p.id, space_id: 'qa', op, data, ...extra,
  })
  // A separate browser decision at the simulated peer. No re-entry from an RPC.
  async function decide(url, subject) {
    const intent = handoffs.get(new URL(url).pathname.split('/').at(-1))
    if (!intent || subject.binding_id !== intent.binding_id || subject.generation !== intent.generation) return false
    const check = await peerCall('task.preview', { ...subject, task_id: intent.task_id, intent: 'manage' })
    if (check.result !== 'ok' || check.data.revision !== intent.task_revision) return false
    if (intent.intent === 'unlink') {
      if (registry.get(intent.link_id)?.link_revision !== intent.link_revision) return false
      registry.delete(intent.link_id)
    } else {
      registry.set('live', { ...item, link_id: 'live', mode: 'live', revision: 9 })
    }
    return true
  }
  try {
    await stopChild(server)
    const dir = join(root, 'sharilla')
    mkdirSync(dir)
    for (const file of ['key.pem', 'cert.pem']) copyFileSync(join(temp, 'tracker-bridge', file), join(dir, file))
    writeFileSync(join(dir, 'peer.pem'), peer.cert)
    writeFileSync(settings, JSON.stringify(config))
    await startServer()
    assert.deepEqual((await projects(editor.token)).knowledge, {
      peer_id: 'studio', origin: config.web_origin, space_id: 'qa',
    })
    assert((await get('/capabilities?project_id=' + p.id, editor.token)).operations.includes('knowledge.list'))
    assert.equal((await peerCall('capabilities', {})).result, 'ok')
    assert.equal((await peerCall('links.list', {})).result, 'unavailable')
    assert.equal((await peerCall('capabilities', {}, { version: 2 })).result, 'unsupported_version')
    assert.equal(calls, 0)
    const pair = async actor => {
      const key = randomUUID()
      const start = () => post(pairing + '/start', actor.token, {}, { key })
      const first = await start()
      assert.equal(first.state, 'pending')
      assert.equal((await start()).pairing_code, first.pairing_code)
      const code = { pairing_code: first.pairing_code }
      assert.equal((await peerCall('pair.inspect', code, { space_id: 'different' })).result, 'unavailable')
      assert.equal((await peerCall('pair.inspect', code)).data.username, first.username)
      const approve = { ...code, binding_id: randomUUID(), remote_name: 'knowledge-user', expires_at: Math.floor(Date.now()/1000) + 3600 }
      const accepted = await peerCall('pair.approve', approve)
      assert.equal(accepted.result, 'ok')
      assert.deepEqual(await peerCall('pair.approve', approve), accepted)
      const generation = accepted.data.generation
      assert.equal((await get(pairing, actor.token)).state, 'review')
      await get(links, actor.token, hidden)
      assert.equal((await post(pairing + '/confirm', actor.token, { generation })).state, 'active')
      assert.equal((await peerCall('pair.approve', approve)).result, 'unavailable')
      return { binding_id: approve.binding_id, generation }
    }
    editorBinding = await pair(editor)
    viewerBinding = await pair(viewer)
    const preview = { ...editorBinding, intent: 'manage', task_id: task.key }
    const shown = await peerCall('task.preview', preview)
    assert.equal(shown.result, 'ok')
    assert.equal(shown.data.task_id, task.id)
    assert(!('description' in shown.data))
    for (const extra of [{ user_id: editor.user_id }, { ...viewerBinding }, { generation: 99 }]) {
      assert.deepEqual(await peerCall('task.preview', { ...preview, ...extra }), { result: 'unavailable', data: {} })
    }
    assert.equal((await peerCall('task.preview', { ...preview, ...viewerBinding, intent: 'read' })).result, 'ok')
    assert.equal(calls, 0, 'peer handlers must not recurse')

    const expected = { items: [item], next_cursor: 'more', can_manage: true }
    const allowed = await send('/api/v1' + links, { token: editor.token })
    assert.equal(allowed.headers['cache-control'], 'no-store')
    assert.deepEqual(JSON.parse(allowed.bytes).data, expected)
    if (process.argv.includes('--browser-cache')) await verifyBrowserCache(links, editor, viewer, () => calls)
    // Keep this event loop free to service the CLI's request to the simulated peer.
    const { stdout } = await promisify(execFile)(binary, ['--json', ...remote(editor.file),
      '--project', p.id, '--task', task.key, 'knowledge', 'list'], { cwd: temp, timeout: 10000 })
    assert.deepEqual(JSON.parse(stdout).data, expected)
    assert.deepEqual(await get(links, viewer.token), { items: [], next_cursor: null, can_manage: false })
    assert.deepEqual((await get(links + '?cursor=more', editor.token)).items, [])
    const open = links + '/doc?link_revision=4&revision=7'
    assert.equal((await get(open, editor.token)).url, config.web_origin + '/integrations/potask/links/doc/7')
    const denied = await send('/api/v1' + open, { token: viewer.token })
    assert.equal(denied.status, 404)
    assert.equal(denied.headers['cache-control'], 'no-store')
    checkPrivate(denied.bytes, 'denied link')
    const author = await verifyDrafts({owner, editor, p, base, card, task, links, item, open, pair, editorBinding,
      peerCall, drafts, webOrigin: config.web_origin})
    mode = 'unavailable'
    await get(open, editor.token, hidden)
    mode = 'stale'
    await get(open, editor.token, hidden)
    mode = 'redirect'
    await get(open, editor.token, offline)
    for (mode of ['wrong_peer','wrong_task','wrong_generation','unknown','extra','version']) {
      const bad = await send('/api/v1' + links, { token: editor.token })
      assert.equal(bad.status, 503)
      assert.equal(bad.headers['cache-control'], 'no-store')
      checkPrivate(bad.bytes, 'invalid peer response')
    }
    mode = 'ok'
    await verifyIsolation({ owner, editor, viewer, base, card, task, p })
    const key = randomUUID()
    const handoff = links + '/handoffs'
    const create = { intent: 'link' }, remove = { intent: 'unlink', link_id: 'doc', link_revision: 4 }
    const revision = task.revision
    const before = calls
    await post(handoff, viewer.token, create, { revision, fail: 'forbidden' })
    await post(handoff, editor.token, create, { revision: revision + 1, fail: 'revision_conflict' })
    assert.equal(calls, before)
    mode = 'drop'
    await post(handoff, editor.token, create, { revision, key, ...offline })
    mode = 'ok'
    const resumed = await post(handoff, editor.token, create, { revision, key })
    assert.equal(resumed.url, config.web_origin + '/integrations/potask/handoffs/' + seen.get(key))
    assert.deepEqual(await post(handoff, editor.token, create, { revision, key }), resumed)
    await post(handoff, editor.token, remove, { revision, key, fail: 'idempotency_conflict' })
    assert.equal(seen.size, 1)
    assert.equal(await decide(resumed.url, viewerBinding), false)
    assert.equal(await decide(resumed.url, editorBinding), true)
    assert.equal(await decide(resumed.url, editorBinding), true)
    assert.deepEqual((await get(links, editor.token)).items.map(i => i.mode), ['pinned', 'live'])
    const unlink = await post(handoff, editor.token, remove, { revision })
    assert.equal(await decide(unlink.url, editorBinding), true)
    assert.deepEqual((await get(links, editor.token)).items.map(i => i.mode), ['live'])
    assert.equal(seen.size, 2)
    assert.equal((await get(card, editor.token)).revision, revision)
    const stale = await post(handoff, editor.token, create, { revision })
    await patch(card, owner, { priority: 'high' }, revision)
    assert.equal(await decide(stale.url, editorBinding), false)
    mode = 'revoked'
    await get(links, viewer.token, hidden)
    assert.equal((await get(pairing, viewer.token)).state, 'unpaired')

    async function delayed(action) {
      mode = 'hold'
      const waiting = new Promise(resolve => { pending = resolve })
      let completed = false
      const reply = send('/api/v1' + links, { token: editor.token }).finally(() => { completed = true })
      await Promise.race([waiting, delay(4000, null, { ref: false }).then(() => assert.fail('No RPC'))])
      try {
        await action()
        assert(!completed, 'Local action did not finish during the held RPC')
      } finally { release() }
      const result = await reply
      assert([403, 404, 503].includes(result.status))
      checkPrivate(result.bytes, 'late response')
      mode = 'ok'
    }
    let revokeMs
    await delayed(async () => {
      const start = performance.now()
      await post(pairing + '/revoke', editor.token, { generation: editorBinding.generation })
      revokeMs = Math.ceil(performance.now() - start)
      assert.equal((await peerCall('task.preview', preview)).result, 'unavailable')
    })
    editorBinding = await pair(editor)
    const checkDisabled = await submittedAttempt({ owner, card, base, peerCall, author, editorBinding })
    let disableStart, hiddenMs
    await delayed(async () => {
      disableStart = performance.now()
      rmSync(settings)
      assert(!('knowledge' in await projects(editor.token)))
      hiddenMs = Math.ceil(performance.now() - disableStart)
    })
    const after = calls
    await get(links, editor.token, offline)
    assert.equal(calls, after)
    assert.equal((await get(card, editor.token)).id, task.id)
    // Wait for the tracker monitor to finish its invalidation and close the listener.
    for (let retry = 0; ; retry++) {
      try { await peerCall('capabilities', {}) } catch (error) {
        if (error.code === 'ECONNREFUSED') break
        if (error.code !== 'ECONNRESET') throw error
      }
      assert(retry < 40, 'Bridge listener still active')
      await delay(100)
    }
    const closedMs = Math.ceil(performance.now() - disableStart)
    console.log('M16 timing ms ' + JSON.stringify({ revokeMs, hiddenMs, closedMs }))
    writeFileSync(settings, JSON.stringify(config))
    await get(links, editor.token, offline)
    assert.equal(calls, after)
    await stopChild(server)
    await startServer()
    assert.equal((await peerCall('capabilities', {})).result, 'ok')
    await checkDisabled()
    console.log('T162 tracker: live disable, same configuration restart, submitted attempt stays closed OK')
    await verifyRollout({ owner, editor, viewer, p, base, card, task, links, pairing, settings, config, pair,
      peerCall, projects, drafts, editorBinding, getCalls: () => calls, setBinding: b => { editorBinding = b } })
  } finally {
    release?.()
    peerServer.closeAllConnections()
    await new Promise(resolve => peerServer.close(resolve))
  }
})
console.log('M14 tracker + simulated knowledge peer: mTLS, pairing, preview, visibility, handoff, replay, revocation and disable OK')
