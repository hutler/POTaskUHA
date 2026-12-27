import { request } from 'node:https'

// Never rethrow an upstream message. It may contain credentials or private page content.
const codes = new Set([
  'lease_lost', 'agent_inactive', 'forbidden', 'not_found', 'unauthenticated',
  'idempotency_conflict', 'revision_conflict', 'cursor_expired', 'knowledge_revoked',
  'source_unavailable', 'source_mismatch', 'invalid_input', 'invalid_response',
  'stale_evidence', 'response_lost', 'proof_expired', 'unavailable',
])
export function fault(code) {
  const safe = codes.has(code) ? code : 'unavailable'
  return Object.assign(new Error(safe), { code: safe })
}

// HTTPS client for a dedicated POTaskUHA agent. No redirects, proxy or inherited cookies.
export function createTracker({ origin, ca, token }) {
  let url
  try { url = new URL(origin) } catch { throw fault('invalid_input') }
  if (url.protocol !== 'https:' || url.origin !== origin || !ca?.length || !token?.trim()) {
    throw fault('invalid_input')
  }
  return async ({ method, path, body, key }) => {
    if (!path.startsWith('/api/v1/projects/') || !['GET', 'POST'].includes(method)
        || (method === 'POST' && !key)) throw fault('invalid_input')
    const headers = { Authorization: 'Bearer ' + token.trim(), Accept: 'application/json' }
    if (key) headers['Idempotency-Key'] = key
    if (body) headers['Content-Type'] = 'application/json'
    try {
      return await new Promise((resolve, reject) => {
        const lost = () => reject(fault('response_lost'))
        const req = request(url, {
          path, method, headers, ca, agent: false, rejectUnauthorized: true,
          signal: AbortSignal.timeout(10_000),
        }, res => {
          const chunks = []
          let size = 0
          res.on('error', lost)
          res.on('data', chunk => {
            size += chunk.length
            if (size > 1024 * 1024) {
              reject(fault('invalid_response'))
              res.destroy()
            } else chunks.push(chunk)
          })
          res.on('end', () => {
            let reply
            try { reply = JSON.parse(Buffer.concat(chunks)) } catch { return reject(fault('invalid_response')) }
            if (reply?.schema_version !== 1 || !reply.request_id) return reject(fault('invalid_response'))
            if (![200, 201].includes(res.statusCode)) return reject(fault(reply.error?.code))
            if (!reply.data) return reject(fault('invalid_response'))
            resolve(reply.data)
          })
        })
        req.on('error', e => {
          if (['ABORT_ERR', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(e.code)) lost()
          else reject(fault('unavailable'))
        })
        req.end(body ? JSON.stringify(body) : undefined)
      })
    } catch (e) {
      throw fault(e?.code)
    }
  }
}
