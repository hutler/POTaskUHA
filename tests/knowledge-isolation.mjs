// T162. Real tracker surfaces, synthetic markers known only to the page service.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { address, ca, cli, del, get, guardSecret, local, mcp, post, remote, send, temp, tokenFile } from './e2e.mjs'
import { createRequire } from 'node:module'

// No Playwright routing here: Chromium must be free to serve a cached response.
// Simulate the same profile signing in as someone else, without clearing the HTTP cache.
export async function verifyBrowserCache(links, editor, viewer, calls) {
  const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  try {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
    const page = await ctx.newPage()
    const origin = 'https://' + address
    await page.goto(origin + '/health')
    const signIn = token => ctx.addCookies([{
      name: '__Host-potask', value: token, url: origin + '/', httpOnly: true, secure: true, sameSite: 'Strict',
    }])
    const read = () => page.evaluate(async path => {
      try {
        const response = await fetch(path, { cache: 'force-cache' })
        return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() }
      } catch {
        return null
      }
    }, '/api/v1' + links)
    await signIn(editor.token)
    const allowed = await read()
    assert.equal(allowed?.status, 200)
    assert.equal(allowed.cache, 'no-store')
    assert(allowed.body.data.items.some(item => item.title === markers.title))
    // With a real peer we cannot inspect its in-memory counters. In that case
    // use same-origin resource timing to distinguish transfer from cache reuse.
    const transfers = calls ?? (() => page.evaluate(path => performance
      .getEntriesByName(new URL(path, location.href).href)
      .filter(entry => entry.transferSize > 0).length, '/api/v1' + links))
    const before = await transfers()
    await ctx.setOffline(true)
    assert.equal(await read() === null, true, 'Offline read reused the private projection')
    await signIn(viewer.token)
    await ctx.setOffline(false)
    const hidden = await read()
    assert.equal(hidden?.status, 200)
    checkPrivate(hidden, 'browser after session change')
    assert.equal(hidden.body.data.items.length, 0)
    assert(await transfers() > before, 'Browser did not request a fresh projection')
    await ctx.close()
    console.log('T162 Chrome ' + browser.version() + ': offline and cross-session HTTP cache OK')
  } finally { await browser.close() }
}

export const markers = Object.fromEntries(['title', 'page', 'body', 'diff', 'draft'].map(key => {
  const marker = key + randomUUID().replaceAll('-', '')
  guardSecret(marker) // Includes stderr of the disposable server and ordinary CLI/MCP replies.
  return [key, marker]
}))

export function checkPrivate(value, surface) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  for (const [field, marker] of Object.entries(markers)) {
    assert(!bytes.includes(marker), 'Private ' + field + ' marker in ' + surface)
  }
}

// A real event and mention prove that an empty queue or a disconnected stream cannot pass.
async function checkFeed({ base, card, owner, viewer, editor }) {
  const headers = { Authorization: 'Bearer ' + viewer.token, Accept: 'text/event-stream' }
  const stream = await new Promise((resolve, reject) => {
    httpsGet('https://' + address + '/api/v1' + base + '/events',
      { ca, headers, agent: false }, resolve).on('error', reject)
  })
  try {
    assert.equal(stream.statusCode, 200)
    stream.setTimeout(12000, () => stream.destroy(new Error('No tracker event')))
    let ready = false, sent = false
    for await (const line of createInterface({ input: stream })) {
      checkPrivate(line, 'SSE')
      if (line.startsWith('event:')) ready = line.slice(6).trim() === 'ready'
      if (!ready || !line.startsWith('data:')) continue
      if (sent) {
        assert.equal(JSON.parse(line.slice(5)).kind, 'comment.add')
        return
      }
      sent = true
      // The editor can see this title while the subscriber cannot.
      const allowed = await get(card + '/knowledge', editor.token)
      assert(allowed.items.some(item => item.title === markers.title))
      await post(card + '/comments', owner, { body: '@observer Check Tide' })
    }
    assert.fail('SSE ended before the comment was observed')
  } finally { stream.destroy() }
}

export async function verifyIsolation({ owner, editor, viewer, base, card, task, p }) {
  await checkFeed({ base, card, owner, editor, viewer })
  for (const path of [card, card + '/history', card + '/context', card + '/preview',
    base + '/tasks', base + '/board', base + '/events?since=0', base + '/notifications',
    base + '/assignments', base + '/proposals']) {
    const data = await get(path, viewer.token)
    checkPrivate(data, 'tracker projection')
    if (path.endsWith('/notifications')) assert(data.unread > 0)
    if (path.endsWith('/events?since=0')) assert(data.items.some(e => e.kind === 'comment.add'))
  }
  for (const q of [task.title, ...Object.values(markers)]) {
    const result = await get(base + '/search?q=' + encodeURIComponent(q), viewer.token)
    assert.equal(result.total, q === task.title ? 1 : 0)
    checkPrivate(result, 'search')
  }
  const file = tokenFile(viewer.token)
  const exported = cli([...remote(file), '--project', p.id, 'task', 'list'])
  assert(exported.items.some(t => t.id === task.id))
  checkPrivate(exported, 'CLI JSON')
  const reader = await post(base + '/agents', owner, { name: 'T162 reader', scopes: ['task.get'] })
  const client = await mcp(tokenFile(reader.token), p.id)
  try {
    assert(!(await client.list()).some(name => name.startsWith('knowledge_')))
    checkPrivate(await client.call('task_get', { task_id: task.id }), 'MCP')
  } finally {
    await client.close()
    await del(base + '/agents/' + reader.agent_id, owner)
  }

  const report = join(temp, 'knowledge-diagnostics.json')
  checkPrivate(cli([...local(), '--out', report, 'support']), 'support')
  checkPrivate(readFileSync(report), 'support file')
  const health = await send('/health')
  assert.equal(health.status, 200)
  checkPrivate(health.bytes, 'health')
  const snapshot = join(temp, 'knowledge-snapshot')
  const backup = cli([...local(), '--out', snapshot, 'backup', 'create'], {})
  assert.equal(backup.status, 'created')
  assert.equal(cli([...local(), 'backup', 'verify'], { backup: snapshot }).checksum, backup.checksum)
  for (const entry of readdirSync(snapshot, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) checkPrivate(readFileSync(join(entry.parentPath, entry.name)), 'backup')
  }
  console.log('T162 tracker: history, context, search, notifications, SSE, CLI JSON, MCP, diagnostics and backup OK')
}

// Keep all inputs except adapter availability constant across restart. A task edit or
// worker revocation here would mask a missing invalidation of the confirmed attempt.
export async function submittedAttempt({ owner, card, base, peerCall, author, editorBinding }) {
  const task = await get(card, owner)
  const scopes = ['task.context', 'knowledge.attest', 'assignment.list', 'assignment.claim', 'assignment.submit']
  const { agent_id, token } = await post(base + '/agents', owner, { name: 'T162 writer', scopes })
  const job = await post(card + '/assignments', owner, { agent_id, goal: 'Test connection lifetime' })
  const path = base + '/assignments/' + job.id
  const { generation } = await post(path + '/claim', token, {})
  const challenge_id = randomUUID()
  const proof = await post(path + '/knowledge/attest', token, { generation, task_revision: task.revision, challenge_id })
  guardSecret(proof.attestation)
  const check = (mode, b, payload) => peerCall('knowledge.assignment_check', {
    mode, binding_id: b.binding_id, binding_generation: b.generation, assignment_id: job.id,
    agent_id, task_id: task.id, task_revision: task.revision, generation, ...payload,
  })
  const prepared = await check('prepare', author, { challenge_id, attestation: proof.attestation })
  assert.equal(prepared.result, 'ok')
  await post(path + '/submit', token, { generation, result: 'Done' })
  const review = () => check('review', editorBinding, { attempt_ref: prepared.data.attempt_ref })
  assert.equal((await review()).result, 'ok')
  return async () => {
    assert.equal((await get(card, owner)).revision, task.revision)
    assert.equal((await get('/whoami', token)).user_id, agent_id)
    assert.deepEqual(await review(), { result: 'unavailable', data: {} })
    await del(base + '/agents/' + agent_id, owner)
  }
}
