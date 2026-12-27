import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { failure, withServer } from './client.mjs'
import { identity, random, sector } from './fixture.mjs'
import { metrics, percentiles, rounded, dbSize, serverRss } from './stats.mjs'
import { verify } from './verify.mjs'

const readCycle = ['board', 'card', 'board', 'card', 'board', 'search']
const writeCycle = [
  'update',
  'transition',
  'update',
  'comment',
  'update',
  'update',
  'transition',
  'update',
  'comment',
  'update',
]
const action = { update: 'task.update', transition: 'task.transition', comment: 'comment.add' }

function operations(fixture, profile, base) {
  const { cards, users } = fixture
  const { seed } = profile
  const randomIndex = random(seed ^ 0x7f4516e5)
  const targets = cards.slice()
  for (let i = targets.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1)
    ;[targets[i], targets[j]] = [targets[j], targets[i]]
  }
  let read = 0,
    write = 0
  return (i) => {
    const id = identity(seed, 'request', i)
    const user = users[(i + Math.floor(i / 40)) % users.length]
    if (i % 4 !== 3) {
      const kind = readCycle[read++ % readCycle.length]
      if (kind === 'board') return { id, user, kind, path: base + '/board?sprint=active&limit=50' }
      if (kind === 'search') {
        const query = sector(randomIndex(200))
        return { id, user, kind, query, path: base + '/search?q=' + encodeURIComponent(query) + '&limit=50' }
      }
      const task = cards[randomIndex(cards.length)].id
      return { id, user, kind, task, path: base + '/tasks/' + task }
    }
    const kind = writeCycle[write % writeCycle.length]
    const { id: task, status } = targets[write++]
    const path = base + '/tasks/' + task
    const common = { id, user, kind, task, action: action[kind], write: true, path, method: 'POST' }
    if (kind === 'comment')
      return { ...common, path: path + '/comments', body: { body: 'Проверка маяка · ' + id } }
    if (kind === 'transition')
      return {
        ...common,
        path: path + '/transitions',
        revision: 1,
        body: { status: status === 'todo' ? 'in_progress' : 'todo' },
      }
    return { ...common, method: 'PATCH', revision: 1, body: { estimate: write } }
  }
}

function valid(op, data, profile) {
  if (!data) return false
  switch (op.kind) {
    case 'board':
      return (
        data.total === profile.active &&
        data.items?.length === 50 &&
        data.items.every((t, i) => t.key === 'LOAD-' + (i + 1))
      )
    case 'search':
      return (
        data.total === profile.tasks / 200 &&
        data.items?.length === Math.min(50, data.total) &&
        data.items.every((t) => t.title.includes(op.query))
      )
    case 'card':
      return data.id === op.task && data.comments?.length >= 2
    case 'update':
      return data.id === op.task && data.estimate === op.body.estimate && data.revision === 2
    case 'transition':
      return data.id === op.task && data.status === op.body.status && data.revision === 2
    case 'comment':
      return data.id && data.body === op.body.body
  }
}

async function execute(target, server) {
  const { report, fixture, file } = target
  const { profile } = report
  const { pid, base, call, feed } = server
  const { warmup, seconds } = profile
  await target.bridge?.connect(server)
  report.host.tcpConnectMs = percentiles(server.tcp)
  const resources = (report.resources = {
    beforeBytes: dbSize(file),
    peakDbBytes: dbSize(file),
    rssSamples: 0,
    peakRssBytes: null,
  })
  const sample = async () => {
    const memory = await serverRss(pid)
    if (memory?.current > 0) {
      resources.peakRssBytes = Math.max(memory.peak || memory.current, resources.peakRssBytes)
      resources.lastRssBytes = memory.current
      resources.rssSamples++
    }
  }
  await sample()
  const next = operations(fixture, profile, base)
  const fingerprint = createHash('sha256')
  const pending = new Set()
  const rows = [],
    samples = []
  const traces = (report.windows = [])
  let windowStart = 0,
    last = 0
  function flush(until) {
    const window = rows.slice(last, until)
    const done = window.filter((r) => r.success)
    const active = window.filter((r) => r.write && r.success)
    traces.push({
      phase: windowStart < warmup ? 'warmup' : 'measured',
      from: windowStart,
      until: until / 40,
      dispatched: window.length,
      completedAtBoundary: window.filter((r) => r.finished !== undefined).length,
      errorsAtBoundary: window.filter((r) => r.failure).length,
      inflight: pending.size,
      dbBytes: dbSize(file),
      boardP95Ms: percentiles(done.filter((r) => r.kind === 'board').map((r) => r.latency)).p95,
      writeP95Ms: percentiles(active.map((r) => r.latency)).p95,
      queueP95Ms: percentiles(active.flatMap((r) => r.timing?.queue ?? [])).p95,
    })
    const w = traces.at(-1)
    console.error(
      't=' + w.until + 's',
      w.phase,
      'in-flight',
      w.inflight,
      'board/write p95 ms',
      w.boardP95Ms,
      w.writeP95Ms,
    )
    windowStart = w.until
    last = until
  }
  const start = performance.now() + 25
  const anchor = start + warmup * 1000
  async function send(op, row) {
    try {
      const reply = await call({ ...op, token: op.user.token })
      row.finished = reply.end - row.anchor
      row.latency = reply.latency
      row.timing = reply.timing
      row.ack = reply.status >= 200 && reply.status < 300 && !reply.error
      row.success = row.ack && valid(op, reply.data, profile)
      if (!row.success) row.failure = reply.status + ':' + (reply.error || 'invalid-content')
      if (op.kind === 'comment' && row.ack && reply.data) row.commentId = reply.data.id
    } catch (e) {
      row.finished = performance.now() - row.anchor
      row.latency = performance.now() - row.sent
      row.success = false
      row.failure = e.code || e.safeReason || e.name
    }
  }
  console.error('SSE ready:', feed.ready, '· warmup', warmup, 's · measurement', seconds, 's')
  for (let i = 0; i < 40 * (warmup + seconds); i++) {
    const due = start + i * 25
    const wait = due - performance.now()
    if (wait > 0) await delay(Math.ceil(wait))
    if (!server.alive()) throw failure('Server stopped before the end of the run')
    if (i % 40 === 0) {
      const sec = i / 40
      resources.peakDbBytes = Math.max(resources.peakDbBytes, dbSize(file))
      if (sec > 0 && sec % 30 === 0) samples.push(sample())
      if (sec > 0 && (sec === warmup || sec - windowStart === 60)) flush(i)
    }
    target.bridge?.dispatch(i, server)
    const op = next(i)
    const measured = i >= warmup * 40
    const row = { id: op.id, kind: op.kind, write: !!op.write, measured, anchor: measured ? anchor : start }
    if (op.write) Object.assign(row, { task: op.task, actor: op.user.id, action: op.action, body: op.body })
    fingerprint.update(op.id + op.user.id + op.path + JSON.stringify(op.body ?? null))
    rows.push(row)
    row.inflight = pending.size + 1
    row.sent = performance.now()
    row.dispatchDelay = Math.max(0, row.sent - due)
    const job = send(op, row).finally(() => pending.delete(job))
    pending.add(job)
  }
  const remaining = anchor + seconds * 1000 - performance.now()
  if (remaining > 0) await delay(Math.ceil(remaining))
  if (target.bridge) report.measuredWallMs = rounded(performance.now() - anchor)
  flush(rows.length)
  await Promise.all([...pending])
  await target.bridge?.drain()
  target.signal.throwIfAborted()
  report.requestsSha256 = fingerprint.digest('hex')
  report.warmup = warmup ? metrics(rows.slice(0, warmup * 40), warmup) : null
  report.measured = metrics(rows.slice(warmup * 40), seconds)
  const writes = rows.filter((r) => r.write)
  const until = performance.now() + 10000
  while (feed.received < feed.limit * feed.clients && performance.now() < until && !feed.disconnects)
    await delay(50, undefined, { signal: target.signal })
  // Separate control outside the timed interval: replay a stale task revision
  // under a fresh request ID. It must not produce audit or SSE entries.
  const changed = writes.find((r) => r.kind === 'update' && r.success)
  const conflict =
    changed &&
    (await call({
      method: 'PATCH',
      path: base + '/tasks/' + changed.task,
      token: fixture.users[0].token,
      id: identity(profile.seed, 'conflict', 0),
      body: { estimate: 999999 },
      revision: 1,
    }))
  report.plannedConflict = {
    sent: changed ? 1 : 0,
    status: conflict?.status,
    code: conflict?.error,
    ms: conflict && rounded(conflict.latency),
  }
  await Promise.all([...samples, sample()])
  resources.afterBytes = dbSize(file)
  resources.peakDbBytes = Math.max(resources.peakDbBytes, resources.afterBytes)
  return writes
}
export async function run(target) {
  let feed, writes
  await withServer(target, async (server) => {
    feed = server.feed
    writes = await execute(target, server)
  })
  verify(target, feed, writes)
}
