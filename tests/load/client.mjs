import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { request, Agent } from 'node:https'
import { createServer, connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function failure(safeReason) {
  return Object.assign(new Error(safeReason), { safeReason })
}
export async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((resolve) => listener.close(resolve))
  return port
}

function jsonCall(options, { method = 'GET', token, body, revision, id = randomUUID(), path }) {
  const headers = { 'X-Request-ID': id }
  if (token) headers.Authorization = 'Bearer ' + token
  if (revision !== undefined) headers['If-Match'] = '"' + revision + '"'
  if (body) {
    headers['Content-Type'] = 'application/json'
    headers['Idempotency-Key'] = id
  }
  const bytes = body ? JSON.stringify(body) : undefined
  return new Promise((resolve, reject) => {
    const start = performance.now()
    const req = request({ ...options, path: '/api/v1' + path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.once('error', reject)
      res.once('end', () => {
        const end = performance.now()
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (payload.request_id !== id || payload.schema_version !== 1)
            throw failure('Unexpected response envelope')
          const timing = {}
          for (const [, name, ms] of (res.headers['server-timing'] || '').matchAll(
            /(queue|writer)\s*;\s*dur=([0-9.]+)/g,
          ))
            timing[name] = Number(ms)
          resolve({
            start,
            end,
            latency: end - start,
            status: res.statusCode,
            data: payload.data,
            error: payload.error?.code,
            timing,
          })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.setTimeout(30000, () => req.destroy(failure('HTTP timeout')))
    req.once('error', reject)
    req.end(bytes)
  })
}

// Each authenticated client has its own persistent TLS connection. Record
// arrival times by sequence. Resolve the matching audit timestamp after shutdown.
function subscribe(options, path, token, client, feed) {
  let cursor = 0,
    ready = false
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => req.destroy(failure('SSE ready timeout')), 30000)
    const req = request(
      {
        ...options,
        path: '/api/v1' + path + '/events',
        headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy(failure('SSE HTTP ' + res.statusCode))
          return
        }
        res.setEncoding('utf8')
        let data = ''
        const handle = (packet) => {
          const event = packet.match(/^event: *(.*)$/m)?.[1] || 'message'
          const id = Number(packet.match(/^id: *(\d+)$/m)?.[1])
          if (event === 'ready') {
            if (id !== 0 || ready) throw failure('Unexpected initial SSE sequence')
            clearTimeout(timer)
            ready = true
            feed.ready++
            resolve()
            return
          }
          if (!/^data:/m.test(packet)) return
          if (event !== 'message' || !ready) {
            feed.resync++
            return
          }
          const item = JSON.parse(packet.match(/^data: *(.*)$/m)[1])
          if (!Number.isSafeInteger(id) || item.sequence !== id || id < 1 || id > feed.limit) {
            feed.invalid++
            return
          }
          if (id <= cursor) {
            feed.duplicates++
            return
          }
          if (id !== cursor + 1) feed.gaps += id - cursor - 1
          cursor = id
          const prev = feed.events[id]
          if (prev && (prev.task_id !== item.task_id || prev.kind !== item.kind)) feed.invalid++
          feed.events[id] = item
          feed.arrivals[(id - 1) * feed.clients + client] = Date.now()
          feed.received++
        }
        res.on('data', (chunk) => {
          data += chunk.replaceAll('\r', '')
          try {
            let i
            while ((i = data.indexOf('\n\n')) !== -1) {
              handle(data.slice(0, i))
              data = data.slice(i + 2)
            }
          } catch {
            feed.invalid++
            req.destroy(failure('Invalid SSE frame'))
          }
        })
        res.on('error', () => {})
      },
    )
    req.once('close', () => {
      clearTimeout(timer)
      if (!feed.closing) feed.disconnects++
      if (!ready) reject(failure('SSE closed before ready'))
    })
    req.once('error', reject)
    req.end()
  })
}

async function rtt(port) {
  const timings = []
  for (let i = 0; i < 12; i++) {
    const started = performance.now()
    const socket = connect(port, '127.0.0.1')
    try {
      await once(socket, 'connect')
      timings.push(performance.now() - started)
    } finally {
      socket.destroy()
    }
  }
  return timings
}

export async function withServer({ report, fixture, bin, tmp, root, signal }, work) {
  const port = await freePort()
  signal.throwIfAborted()
  const agent = new Agent({ keepAlive: true, maxSockets: report.profile.sessions + 256, maxFreeSockets: 32 })
  const options = { host: '127.0.0.1', port, ca: readFileSync(join(root, 'cert.pem')), agent }
  const server = spawn(bin, ['--data-dir', root, '--listen', '127.0.0.1:' + port, 'serve'], {
    cwd: tmp,
    windowsHide: true,
    stdio: 'ignore',
  })
  let serverFailure
  server.on('error', (e) => {
    serverFailure = e
  })
  const call = (command) => {
    signal.throwIfAborted()
    if (serverFailure) throw serverFailure
    return jsonCall(options, command)
  }
  const { users, project } = fixture
  const base = '/projects/' + project
  const { sessions, warmup, seconds } = report.profile
  const limit = (warmup + seconds) * 10
  const feed = {
    limit,
    clients: sessions,
    ready: 0,
    received: 0,
    disconnects: 0,
    invalid: 0,
    resync: 0,
    gaps: 0,
    duplicates: 0,
    arrivals: new Float64Array(limit * sessions),
    events: [],
    closing: false,
  }
  const abort = () => {
    agent.destroy()
    server.kill()
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await once(server, 'spawn')
    for (let i = 0; ; i++) {
      try {
        await call({ path: '/whoami' })
        break
      } catch (e) {
        if (e.code !== 'ECONNREFUSED' || i >= 300 || server.exitCode !== null) throw e
        await delay(100)
      }
    }
    const tcp = await rtt(port)
    console.error('Activating', users.length, 'temporary sessions')
    for (const user of users) {
      const login = await call({
        method: 'POST',
        path: '/auth/activate',
        body: { username: user.username, code: user.code, password: randomUUID() },
      })
      if (!login.data?.token || login.data.user_id !== user.id)
        throw failure('Activation refused: ' + login.status)
      user.token = login.data.token
    }
    for (let i = 0; i < users.length; i += 10) {
      await Promise.all(users.slice(i, i + 10).map((u, n) => subscribe(options, base, u.token, i + n, feed)))
    }
    if (feed.ready !== sessions) throw failure('SSE setup failed')
    await work({
      base,
      feed,
      call,
      tcp,
      pid: server.pid,
      alive: () =>
        !signal.aborted && !serverFailure && server.exitCode === null && server.signalCode === null,
    })
  } finally {
    signal.removeEventListener('abort', abort)
    feed.closing = true
    agent.destroy()
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'exit')
      server.kill()
      await closed
    }
  }
}
