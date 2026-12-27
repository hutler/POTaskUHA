// Trusted parent of a single tracker. The OIDC client, grants, token and
// one-use linking proofs live here. Neither pipe is a network endpoint.
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const opaque = () => randomBytes(32).toString('base64url')
function requireAccess(ok) {
  if (!ok) throw Error('Access denied')
}

function browserSession(origin, site, adapter) {
  const { rp, issuer, clientId, redirectUri } = site
  requireAccess(redirectUri === origin + '/callback' && issuer !== origin && rp && clientId)
  const flows = new Map(), sessions = new Map(), revoked = new Map()
  let syncing
  function synchronize() {
    // OIDC logout also advances the adapter stream. Consume its signed
    // changes and acknowledge them before pinning grants for a new login.
    const client = site.client
    syncing ??= (async () => {
      await client.sync()
      await client.sync()
      requireAccess(client === site.client)
    })().finally(() => { syncing = undefined })
    return syncing
  }
  function drop(id) {
    const row = sessions.get(id)
    sessions.delete(id)
    row?.grant.logout()
    return row
  }
  function sweep() {
    const now = Date.now()
    for (const [id, row] of sessions) if (row.until <= now) drop(id)
    for (const map of [flows, revoked]) for (const [id, row] of map) if (row.until <= now) map.delete(id)
  }
  const timer = setInterval(sweep, 30000).unref()
  async function handle(action, input) {
    sweep()
    if (action === 'start') {
      requireAccess(flows.size < 512)
      const attempt = await rp.start()
      const url = new URL(attempt.url)
      requireAccess(url.origin === issuer && url.pathname === '/oidc/authorize' &&
        url.searchParams.get('redirect_uri') === redirectUri && url.searchParams.get('client_id') === clientId)
      const flow = opaque()
      flows.set(flow, { attempt, until: Date.now() + 300000 })
      return { flow, url: url.href }
    }
    if (action === 'finish') {
      const row = flows.get(input.flow)
      flows.delete(input.flow)
      requireAccess(row && sessions.size < 512)
      const login = await rp.finish(row.attempt, redirectUri + '?' + input.query)
      const { sid, sub, iss, azp, exp } = login.claims
      requireAccess(iss === issuer && azp === clientId && sub && sid && !revoked.has(sid))
      await synchronize()
      const grant = await adapter.signIn(site, login)
      try {
        // Check the local member, role and team before issuing a browser session.
        await grant.run('task.list')
        const until = Math.min(exp * 1000, row.until, Date.now() + 300000)
        requireAccess(until > Date.now() && !revoked.has(sid))
        const session = opaque()
        sessions.set(session, { sid, sub, until, grant, access: login.accessToken })
        return { session }
      } catch {
        grant.logout()
        throw Error('Access denied')
      }
    }
    if (action === 'backchannel') {
      const form = new URLSearchParams(input.form)
      requireAccess(form.size === 1 && form.has('logout_token'))
      const { sid, sub } = await rp.verifyLogout(form.get('logout_token'))
      requireAccess(sid && sub)
      const matching = [...sessions].filter(([, row]) => row.sid === sid)
      requireAccess(matching.every(([, row]) => row.sub === sub))
      revoked.set(sid, { until: Date.now() + 300000 })
      for (const [id] of matching) drop(id)
      return true
    }
    const id = input.session
    if (action === 'logout') {
      const row = drop(id)
      if (row) await rp.revoke(row.access)
      return true
    }
    const row = sessions.get(id)
    requireAccess(row && action === 'tasks')
    try {
      const { items } = await row.grant.run('task.list')
      requireAccess(sessions.get(id) === row && !revoked.has(row.sid) && Date.now() < row.until)
      return { items: items.map(({ key, title, status }) => ({ key, title, status })) }
    } catch {
      drop(id)
      throw Error('Access denied')
    }
  }
  return { handle, close() {
    clearInterval(timer)
    for (const id of sessions.keys()) drop(id)
    flows.clear()
    revoked.clear()
  } }
}

import { isIPv4 } from 'node:net'
export async function launchManaged({ binary, dataDir, origin, lanIp, onDenied = () => {} }) {
  const url = new URL(origin)
  const lan = lanIp !== undefined
  requireAccess(lan ? origin === 'https://tasks.studio.test:8445' && isIPv4(lanIp) &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(lanIp) :
    url.origin === origin && url.protocol === 'https:' && url.port && isIPv4(url.hostname) && url.hostname.startsWith('127.'))
  const listen = lan ? lanIp + ':8445' : url.host
  const child = spawn(binary, ['serve', '--listen', listen, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, POTASK_PSINA_ORIGIN: origin, POTASK_PSINA_LAN: lan ? "1" : "0" },
  })
  let web, ready = false, closed = false
  const pending = new Map()
  const exited = once(child, 'close').catch(() => {})
  const send = msg => {
    requireAccess(!closed && child.stdin.writable)
    child.stdin.write(JSON.stringify(msg) + '\n')
  }
  const close = async () => {
    if (!closed) child.kill()
    await exited
  }
  child.stdin.on('error', () => child.kill())
  createInterface({ input: child.stderr }).on('line', line => {
    if (line.startsWith('POTaskUHA ') && line.endsWith(' https://' + listen)) ready = true
  })
  child.once('close', () => {
    closed = true
    web?.close()
    for (const answer of pending.values()) answer(null)
  })
  createInterface({ input: child.stdout }).on('line', async line => {
    try {
      const msg = JSON.parse(line)
      if (msg.return) return pending.get(msg.return)?.(msg.result)
      requireAccess(msg.request)
      let result = null
      try { result = await web.handle(msg.action, msg.fields) } catch (error) {
        // Never forward the original exception, claims, cookie or callback URL.
        onDenied(msg.action, String(error.stack).match(/(?:psina-web|bridge|client)\.mjs:\d+:\d+/g) ?? [])
      }
      send({ reply: msg.request, result })
    } catch { child.kill() }
  })
  for (let i = 0; i < 150 && !ready && !closed; i++) await sleep(100)
  if (!ready || closed) {
    await close()
    throw Error('Tracker did not start')
  }
  return {
    close,
    exited,
    attach(site, adapter) {
      requireAccess(!closed && !web)
      web = browserSession(origin, site, adapter)
    },
    call(operation, input) {
      requireAccess(!closed && pending.size < 64)
      const call = randomUUID()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(null), 8000)
        function finish(value) {
          clearTimeout(timer)
          pending.delete(call)
          if (value == null) reject(Error('Local authorization failed'))
          else resolve(value)
        }
        pending.set(call, finish)
        try { send({ call, operation, input }) } catch { finish(null) }
      })
    },
  }
}
