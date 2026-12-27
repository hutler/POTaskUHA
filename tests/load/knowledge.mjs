// F16. Keep all A10 traffic, sessions, audit and SSE checks. Only the peer is simulated.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { failure, freePort } from './client.mjs'
import { identity } from './fixture.mjs'
import { percentiles } from './stats.mjs'
import { run as workload } from './workload.mjs'

const endpoint = '/bridge/v1'
const web = 'https://wiki.invalid'
const items = Array.from({ length: 20 }, (_, i) => ({
  link_id: 'doc' + i, link_revision: 1, mode: 'pinned', revision: 7, title: 'QA ' + i,
}))
const urlPath = '/integrations/potask/links/doc0/7'
const modes = ['off', 'online', 'offline']

// Generate distinct disposable self-signed service identities with the same binary.
function certificate(bin, dir) {
  execFileSync(bin, ['--data-dir', dir, 'init'], { stdio: 'ignore', windowsHide: true })
  return { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) }
}

function approve(port, tls, project, code) {
  const requestId = randomUUID()
  const binding = randomUUID()
  return new Promise((resolve, reject) => {
    const req = request({
      ...tls, hostname: '127.0.0.1', port, agent: false, method: 'POST', path: endpoint,
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
    }, res => {
      const parts = []
      res.on('data', part => parts.push(part))
      res.on('error', reject)
      res.on('end', () => {
        try {
          const reply = JSON.parse(Buffer.concat(parts))
          if (res.statusCode !== 200 || reply.request_id !== requestId || reply.result !== 'ok')
            throw failure('Pairing approval refused')
          resolve({ binding, generation: reply.data.generation })
        } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify({
      version: 1, sender: 'studio', recipient: 'tide', project_id: project, space_id: 'qa',
      request_id: requestId, op: 'pair.approve',
      data: { pairing_code: code, binding_id: binding, remote_name: 'reader',
        expires_at: Math.floor(Date.now() / 1000) + 7200 },
    }))
  })
}

function bridgeFor({ fixture, report }, mode, inbound, tls) {
  const { users, cards, project } = fixture
  const { seed, seconds, warmup } = report.profile
  const bindings = new Map(), pending = new Set()
  const rows = [], holds = []
  const calls = { capabilities: 0, 'links.list': 0, 'links.resolve': 0 }
  let active = 0, peak = 0, invalid = 0, maxBytes = 0
  const peer = createServer({ ...tls, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    const started = performance.now()
    active++
    peak = Math.max(peak, active)
    res.once('close', () => {
      active--
      if (mode === 'offline') holds.push(performance.now() - started)
    })
    try {
      if (!req.socket.authorized || req.method !== 'POST' || req.url !== endpoint
          || req.headers.authorization || req.headers.cookie) throw failure('Unexpected RPC')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { data, ...ctx } = JSON.parse(Buffer.concat(chunks))
      if (ctx.version !== 1 || ctx.sender !== 'tide' || ctx.recipient !== 'studio'
          || ctx.project_id !== project || ctx.space_id !== 'qa' || !Object.hasOwn(calls, ctx.op))
        throw failure('Unexpected bridge envelope')
      calls[ctx.op]++
      // The offline peer completes TLS and reads the RPC but gives no answer.
      // The tracker must release its own slot at the two second deadline.
      if (mode === 'offline') return
      let result
      if (ctx.op === 'capabilities') result = { operations: ['links.list', 'links.resolve', 'pinned'] }
      else {
        const { binding_id, generation, task_id } = data
        if (bindings.get(binding_id) !== generation) throw failure('Unexpected subject')
        result = { binding_id, generation, task_id }
        if (ctx.op === 'links.list') Object.assign(result, { items, next_cursor: null })
        else Object.assign(result, { link_id: 'doc0', link_revision: 1, revision: 7, path: urlPath })
      }
      const output = JSON.stringify({ ...ctx, sender: 'studio', recipient: 'tide', result: 'ok', data: result })
      maxBytes = Math.max(maxBytes, Buffer.byteLength(output))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(output)
    } catch {
      invalid++
      res.destroy()
    }
  })

  async function connect({ base, call }) {
    const status = await call({ path: '/projects', token: users[0].token })
    const configured = !!status.data?.items?.find(p => p.id === project)?.knowledge
    if (configured !== (mode !== 'off')) throw failure('Wrong connector mode')
    if (!configured) return
    const pair = async (user) => {
      const change = (action, body) => call({
        path: base + '/knowledge/pairing/' + action, token: user.token, method: 'POST', body,
      })
      const first = await change('start', {})
      if (!first.data?.pairing_code) throw failure('Could not start pairing')
      const { binding, generation } = await approve(inbound, tls, project, first.data.pairing_code)
      const final = await change('confirm', { generation })
      if (final.data?.state !== 'active') throw failure('Could not confirm pairing')
      bindings.set(binding, generation)
    }
    for (const user of users) await pair(user)
    if (bindings.size !== users.length || calls.capabilities) throw failure('Unexpected setup traffic')
  }

  async function send(row, server, id, index) {
    const task = cards[index % report.profile.active].id
    const suffix = row.kind === 'list' ? '' : '/doc0?link_revision=1&revision=7'
    try {
      const reply = await server.call({
        path: server.base + '/tasks/' + task + '/knowledge' + suffix,
        token: users[index % users.length].token, id,
      })
      row.ms = reply.latency
      if (reply.status === 503 && reply.error === 'source_unavailable' && !reply.data)
        row.state = 'unavailable'
      if (reply.status === 200 && (row.kind === 'list'
        ? reply.data?.items?.length === 20 && reply.data.items.every((item, i) => item.link_id === items[i].link_id)
        : reply.data?.url === web + urlPath)) row.state = 'ok'
    } catch { row.state = 'error' }
  }

  function dispatch(i, server) {
    if (mode === 'off' || (i % 8 !== 0 && i % 40 !== 20)) return
    const kind = i % 8 === 0 ? 'list' : 'open'
    const index = Math.floor(i / 40) * 6 + (kind === 'open' ? 5 : (i % 40) / 8)
    const row = { kind, state: 'error', measured: i >= warmup * 40 }
    rows.push(row)
    const job = send(row, server, identity(seed, 'bridge', i), index).finally(() => pending.delete(job))
    pending.add(job)
  }

  async function drain() {
    await Promise.all([...pending])
    for (let i = 0; active && i < 100; i++) await delay(10)
    const summary = (kind) => {
      const sent = rows.filter(r => r.measured && r.kind === kind)
      const success = sent.filter(r => r.state === 'ok')
      const denied = sent.filter(r => r.state === 'unavailable')
      return {
        sent: sent.length, ok: success.length, unavailable: denied.length,
        errors: sent.length - success.length - denied.length,
        latencyMs: percentiles(success.map(r => r.ms)),
        unavailableMs: percentiles(denied.map(r => r.ms)),
      }
    }
    const expected = mode === 'offline' ? 'unavailable' : 'ok'
    report.bridge = {
      list: summary('list'), open: summary('open'), calls, peak, invalid, active, maxBytes,
      boundSessions: bindings.size, timeoutsMs: percentiles(holds),
      unexpected: rows.filter(r => r.state !== expected).length,
      target: mode === 'off' ? 0 : (warmup + seconds) * 6,
    }
  }
  return { peer, connect, dispatch, drain }
}

export function checkBridge(mode, profile, run) {
  const { seconds, warmup } = profile
  const { list, open, calls, peak, active, invalid, unexpected, maxBytes, boundSessions, timeoutsMs } = run.bridge
  const on = mode === 'online', disabled = mode === 'off'
  const total = disabled ? 0 : 6 * (seconds + warmup)
  const ok = (part, n) =>
    part.sent === (disabled ? 0 : n) && !part.errors
    && part.ok === (on ? n : 0) && part.latencyMs.n === part.ok
    && part.unavailable === (mode === 'offline' ? n : 0) && part.unavailableMs.n === part.unavailable
  return {
    durations: run.measuredWallMs >= seconds * 1000 - 5,
    sessions: boundSessions === (disabled ? 0 : profile.sessions),
    results: !unexpected && ok(list, seconds * 5) && ok(open, seconds),
    traffic: !invalid && !active && peak <= 16 && maxBytes <= 256 * 1024
      && calls.capabilities === total && calls['links.list'] === (on ? total * 5 / 6 : 0)
      && calls['links.resolve'] === (on ? total / 6 : 0),
    listP95: !on || (list.latencyMs.p95 > 0 && list.latencyMs.p95 <= 800),
    timeout: mode !== 'offline' || (timeoutsMs.n === total && timeoutsMs.p95 <= 2200 && timeoutsMs.max <= 2600),
  }
}

export async function run(target, selected) {
  const { report, tmp, root, bin } = target
  const runs = {}
  report.knowledge = { peer: 'simulated-mtls', modes: runs }
  const peer = certificate(bin, join(tmp, 'peer'))
  const local = certificate(bin, join(tmp, 'tracker'))
  for (const mode of selected ? [selected] : modes) {
    console.error('A16 mode:', mode)
    const dir = join(tmp, mode)
    cpSync(root, dir, { recursive: true })
    const result = runs[mode] = {
      profile: report.profile, fixture: report.fixture, host: { ...report.host },
    }
    const current = { ...target, root: dir, file: join(dir, 'potask.db'), report: result }
    const inbound = await freePort()
    const bridge = bridgeFor(current, mode, inbound, { ...peer, ca: local.cert })
    const listener = bridge.peer
    const sockets = new Set()
    listener.on('connection', s => {
      sockets.add(s)
      s.once('close', () => sockets.delete(s))
    })
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    try {
      if (mode !== 'off') {
        const trust = join(dir, 'sharilla')
        mkdirSync(trust)
        for (const name of ['cert.pem', 'key.pem']) copyFileSync(join(tmp, 'tracker', name), join(trust, name))
        writeFileSync(join(trust, 'peer.pem'), peer.cert)
        writeFileSync(join(dir, 'sharilla.json'), JSON.stringify({
          installation_id: 'tide', peer_id: 'studio', epoch: 'one', projects: { [target.fixture.project]: 'qa' },
          origin: 'https://127.0.0.1:' + listener.address().port,
          web_origin: web, listen: '127.0.0.1:' + inbound,
        }))
      }
      await workload({ ...current, bridge })
      result.bridge.checks = checkBridge(mode, report.profile, result)
      result.checks.passed &&= result.checks.boardP95 && result.checks.writeP95
        && Object.values(result.bridge.checks).every(Boolean)
      console.error('A16', mode, 'checks:', result.checks.passed, 'list p95 ms:', result.bridge.list.latencyMs.p95)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => listener.close(resolve))
    }
  }
  report.checks = {
    passed: Object.values(runs).every(mode => mode.checks.passed)
      && new Set(Object.values(runs).map(mode => mode.requestsSha256)).size === 1,
  }
}
