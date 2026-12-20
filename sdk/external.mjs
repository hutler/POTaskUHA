// An operator starts this separate, one-page consumer. The SDK never sends code to the server.
import { randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { readBounded, readPackage } from './files.mjs'
import { check, digest, evaluate, fail, parseJSON, SdkError, testPackage } from './host.mjs'

const authError = () => new SdkError('permission_denied', 'token', 3)
const connectionError = () => new SdkError('unavailable', 'server', 6)
const cursorNumber = (n) => Number.isSafeInteger(n) && n >= 0
const segment = (id) => {
  check(typeof id === 'string' && id.trim() && id !== '.' && id !== '..' && !/[\\/\p{Cc}]/u.test(id), 'id')
  return encodeURIComponent(id)
}
function keyFor(project, { pkg, sha256 }, eventId) {
  const { id, version } = pkg.manifest
  const hash = Buffer.from(digest(JSON.stringify([project, id, version, eventId, sha256])), 'hex')
  // Stable UUIDv8 with application-specific data. The cursor is not part of this key.
  hash[6] = 0x80 | (hash[6] & 15)
  hash[8] = 0x80 | (hash[8] & 63)
  return [hash.subarray(0, 4), hash.subarray(4, 6), hash.subarray(6, 8),
    hash.subarray(8, 10), hash.subarray(10, 16)].map((s) => s.toString('hex')).join('-')
}

function transport(origin, project, ca, token) {
  const base = origin + '/api/v1/projects/' + segment(project) + '/deliveries'
  return function send(path, text, key) {
    return new Promise((ok, reject) => {
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
      if (text) Object.assign(headers, { 'Content-Type': 'application/json', 'Idempotency-Key': key })
      const req = request(base + path, {
        method: text ? 'POST' : 'GET', headers, ca, rejectUnauthorized: true, agent: false,
      }, (res) => {
        const chunks = []
        let total = 0
        res.on('error', () => reject(connectionError()))
        res.on('data', (b) => {
          total += b.length
          if (total > 2 << 20) res.destroy(connectionError())
          else chunks.push(b)
        })
        res.on('end', () => {
          if ([401, 403].includes(res.statusCode)) return reject(authError())
          if (res.statusCode === 404) return reject(new SdkError('not_found', 'delivery', 4))
          if ([409, 410, 412].includes(res.statusCode)) return reject(new SdkError('conflict', 'delivery', 5))
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(connectionError())
          try {
            const answer = parseJSON(Buffer.concat(chunks))
            if (!answer?.data || answer.error) throw connectionError()
            ok(answer.data)
          } catch { reject(connectionError()) }
        })
      })
      req.on('error', () => reject(connectionError()))
      req.setTimeout(15000, () => req.destroy())
      req.end(text ? JSON.stringify({ text }) : undefined)
    })
  }
}

// The injected transport also lets the offline conformance test simulate a broken connection.
export async function consume({ source, origin, project, cursor, send, interrupt = false }) {
  const { pkg, sha256 } = source
  check(pkg.manifest.mode === 'external', 'mode')
  const binding = { server: origin, project, package_sha256: sha256 }
  let since = 0
  try {
    const saved = parseJSON(readBounded(cursor, 4096))
    check(saved && cursorNumber(saved.since) &&
      Object.entries(binding).every(([k, v]) => saved[k] === v), 'cursor', 'conflict', 5)
    since = saved.since
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const page = await send('?since=' + since)
  check(page.package_sha256 === sha256, 'package_sha256', 'conflict', 5)
  check(Array.isArray(page.items) && page.items.length <= 100 && cursorNumber(page.next_since) &&
    page.next_since >= since, 'deliveries', 'invalid_delivery')
  const sent = []
  for (const event of page.items) {
    const text = evaluate(pkg, event, project)
    check(text && event.sequence <= page.next_since, 'event', 'invalid_delivery')
    const result = await send('/' + segment(event.event_id) + '/proposal', text, keyFor(project, source, event.event_id))
    check(result && typeof result.id === 'string' && result.id && result.status === 'submitted',
      'proposal', 'invalid_delivery')
    sent.push(result.id)
    if (interrupt) throw new SdkError('interrupted_after_send', 'cursor', 75)
  }
  // Atomic page checkpoint. A partial page can be replayed with exactly the same per-event keys.
  const next = cursor + '.' + randomUUID() + '.tmp'
  writeFileSync(next, JSON.stringify({ ...binding, since: page.next_since }) + '\n',
    { mode: 0o600, flag: 'wx', flush: true })
  renameSync(next, cursor)
  return { ok: true, sent, next_since: page.next_since }
}

async function main() {
  const names = ['project', 'ca', 'token-file', 'cursor', 'package', 'server']
  const options = Object.fromEntries(names.map((name) => [name, { type: 'string' }]))
  options['interrupt-after-send'] = { type: 'boolean' }
  let args, url
  try {
    args = parseArgs({ options }).values
    url = new URL(args.server)
  } catch { throw new SdkError('invalid_arguments', 'options') }
  check(names.every((name) => args[name]) && url.protocol === 'https:' &&
    url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password,
    'options', 'invalid_arguments')
  const source = testPackage(readPackage(args.package))
  check(source.pkg.manifest.mode === 'external', 'mode')
  const token = readBounded(args['token-file'], 4096).toString('utf8').trim()
  if (!/^[!-~]+$/.test(token)) throw authError()
  const send = transport(url.origin, args.project, readBounded(args.ca, 1 << 20), token)
  return consume({ source, origin: url.origin, project: args.project, cursor: args.cursor,
    send, interrupt: args['interrupt-after-send'] })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await main())) }
  catch (e) { fail(e) }
}
