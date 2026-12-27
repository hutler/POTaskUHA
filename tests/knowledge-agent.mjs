// Run with Node alone. The real tracker + L2 fixture is covered separately.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTracker, runKnowledgeAgent } from '../sdk/examples/knowledge-agent/index.mjs'

const secret = 'marker-private-page'
const ref = {
  instance_id: 'studio', project: 'tide', pipeline_id: 'qa',
  run_id: 'build-7', attempt_id: 'try-2', path: 'Win64/Game.zip', sha256: 'f'.repeat(64),
}
const lode = { instance_id: 'art', depot: 'tide', revision: 42, path: 'actors/hero', lode_id: 'blob' }
const shnir = { instance_id: 'errors', project: 'tide', issue_id: 'fault-7' }
const error = code => Object.assign(new Error(secret), { code })

function fixture({ lose = [], stop } = {}) {
  const events = [], requests = [], drafts = [], receipts = new Map()
  const job = { id: 'job', designated: 'worker', agent_id: 'worker', task_id: 'task', generation: 0, status: 'queued' }
  const source = {
    origin: 'smelter', instance: ref.instance_id, quality: 'confirmed', project: ref.project,
    pipeline_id: ref.pipeline_id, run_id: ref.run_id, attempt_id: ref.attempt_id,
    package: { name: 'Game.zip', sha256: ref.sha256 },
  }
  function save(action, key, body, change) {
    events.push(action)
    assert.match(key, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    if (stop === action) throw error('lease_lost')
    const previous = receipts.get(key)
    if (previous) {
      assert.equal(previous.action, action)
      assert.deepEqual(previous.body, body)
      return previous.reply
    }
    const reply = change()
    receipts.set(key, { action, body: structuredClone(body), reply })
    if (lose.includes(action)) throw error('response_lost')
    return reply
  }
  const tracker = async request => {
    const { method, path, key, body } = request
    requests.push(request)
    const base = '/api/v1/projects/p'
    if (method === 'GET') {
      if (path === base + '/assignments?task_id=task') {
        events.push('list')
        return { items: [{ ...job }] }
      }
      if (path === base + '/tasks/task/context') {
        events.push('context')
        return { task_id: 'task', revision: 6, facts: [{ id: 'title' }], truncated: true, next_cursor: 'next' }
      }
      assert.equal(path, base + '/tasks/task/context?cursor=next')
      return { task_id: 'task', revision: 6, facts: [{ id: 'fact', kind: 'verify_in', source }] }
    }
    assert.equal(method, 'POST')
    const action = path.slice((base + '/assignments/job/').length)
    return save(action, key, body, () => {
      if (action === 'claim') {
        assert.equal(job.status, 'queued')
        job.status = 'running'
        job.generation++
        job.lease_until = new Date(Date.now() + 300_000).toISOString()
      } else {
        assert.equal(job.status, 'running')
        assert.equal(body.generation, job.generation)
        if (action === 'knowledge/attest') {
          assert.deepEqual(body, { generation: 1, task_revision: 6, challenge_id: 'challenge' })
          return { attestation: 'opaque-secret-proof', expires_at: Math.floor(Date.now() / 1000) + 50 }
        }
        if (action === 'submit') {
          assert.equal(drafts.length, 1)
          job.status = 'submitted'
          job.result = body.result
          job.lease_until = null
        } else assert.equal(action, 'renew')
      }
      return { ...job }
    })
  }
  const knowledge = {
    async read({ page_id, revision }) {
      events.push('read')
      return { id: page_id, revision, body: secret }
    },
    challenge(scope, key) {
      return save('challenge', key, scope, () => ({ challenge_id: 'challenge' }))
    },
    prepare(draft, key) {
      return save('prepare', key, draft, () => {
        assert.equal(job.status, 'running')
        assert.equal(draft.attestation, 'opaque-secret-proof')
        assert.equal(draft.base_revision, 7)
        assert.equal(draft.link_revision, 2)
        assert.equal(draft.link_id, 'private-link')
        assert.equal(draft.patch, '+' + secret)
        drafts.push(draft)
        return { draft_id: 'private-draft' }
      })
    },
    async smelter() { return { allowed: true, ...ref } },
    async lode() { return { allowed: true, ...lode, 'X-Lode-Id': 'blob' } },
    async shnir() { return { allowed: true, ...shnir, dump: 'private-dump', log: 'private-log' } },
    publish() { assert.fail('publication is forbidden') },
  }
  const options = {
    tracker, knowledge, project_id: 'p', task_id: 'task', assignment_id: 'job',
    link_id: 'private-link', link_revision: 2, page_id: 'private-page', base_revision: 7,
    run_id: randomUUID(), patch: ({ body }) => '+' + body,
  }
  return { options, knowledge, events, requests, drafts, job, source }
}

const operations = ['claim', 'renew', 'challenge', 'knowledge/attest', 'prepare', 'submit']
for (const lose of [[], operations]) {
  const f = fixture({ lose })
  const ok = { status: 'submitted', generation: 1 }
  assert.deepEqual(await runKnowledgeAgent(f.options), ok)
  assert.deepEqual(await runKnowledgeAgent(f.options), ok)
  assert.equal(f.drafts.length, 1)
  assert.equal(f.job.result, 'Проверка завершена. Требуется решение ответственного.')
  assert.doesNotMatch(JSON.stringify(f.requests), /private-|opaque-secret|challenge_secret/)
  assert.deepEqual(f.events.filter(op => operations.includes(op)),
    operations.flatMap(op => lose.length ? [op, op] : [op]))
}
for (const stop of operations) {
  const f = fixture({ stop })
  await assert.rejects(runKnowledgeAgent(f.options), { code: 'lease_lost', message: 'lease_lost' })
  assert.equal(f.events.at(-1), stop)
  assert.equal(f.drafts.length, stop === 'submit' ? 1 : 0)
}
for (const change of ['proof', 'expired', 'generation']) {
  const f = fixture({ lose: ['submit'] })
  const send = f.options.tracker
  f.options.tracker = async request => {
    if (change === 'generation' && f.job.status === 'submitted') f.job.generation++
    const data = await send(request)
    if (request.path.endsWith('/attest') && change === 'proof') data.expires_at = 1
    if (request.path.endsWith('/renew') && change === 'expired') data.lease_until = new Date(0).toISOString()
    return data
  }
  await assert.rejects(runKnowledgeAgent(f.options), { code: change === 'proof' ? 'proof_expired' : 'lease_lost' })
  assert.equal(f.events.filter(op => op === 'submit').length, change === 'generation' ? 1 : 0)
  assert.equal(f.drafts.length, change === 'generation' ? 1 : 0)
}
for (const mutation of [
  f => { f.job.designated = null },
  f => { f.job.status = 'cancelled' },
  f => { f.knowledge.read = async () => ({ id: f.options.page_id, revision: 8, body: secret }) },
  f => { f.knowledge.prepare = async () => ({}) },
  f => { f.knowledge.prepare = async () => { throw error('forbidden') } },
  f => { f.options.patch = () => { throw error(secret) } },
]) {
  const f = fixture()
  mutation(f)
  await assert.rejects(runKnowledgeAgent(f.options), e => !e.message.includes(secret))
  assert(!f.events.includes('submit'))
}
console.log('M15 SDK: claim, renew, L2 draft, submit, replay and lease loss OK')

const withSources = () => {
  const f = fixture()
  Object.assign(f.options, { smelter: { ...ref, evidence_id: 'fact' }, lode, shnir })
  return f
}
{
  const f = withSources()
  await runKnowledgeAgent(f.options)
  const [draft] = f.drafts
  assert.deepEqual(draft.smelter, ref)
  assert.deepEqual(draft.lode, lode)
  assert.deepEqual(draft.shnir, shnir)
  assert.doesNotMatch(JSON.stringify(f.requests), /build-7|Game.zip|fault-7|blob/)
  assert.doesNotMatch(JSON.stringify(draft), /private-dump|private-log/)
}
{
  const f = withSources()
  f.knowledge.lode = async () => { throw error('forbidden') }
  f.knowledge.shnir = async () => ({ allowed: false, ...shnir })
  await runKnowledgeAgent(f.options)
  assert(!('lode' in f.drafts[0]) && !('shnir' in f.drafts[0]))
}
for (const mutation of [
  ...Object.keys(ref).map(field => f => {
    f.knowledge.smelter = async () => ({ allowed: true, ...ref, [field]: 'other' })
  }),
  f => { f.source.project = 'other' },
  f => { delete f.source.pipeline_id },
  f => { f.source.attempt_id = 'other' },
  f => { f.source.package.sha256 = 'a'.repeat(64) },
  f => { f.options.smelter.evidence_id = ref.run_id },
  f => { f.options.smelter.path = '../other' },
  f => { f.knowledge.smelter = async () => ({ allowed: false, ...ref }) },
  f => { f.knowledge.lode = async () => ({ allowed: true, ...lode, 'X-Lode-Id': 'other' }) },
]) {
  const f = withSources()
  mutation(f)
  await assert.rejects(runKnowledgeAgent(f.options), e =>
    ['invalid_input', 'stale_evidence', 'source_mismatch', 'source_unavailable'].includes(e.code))
  assert(!f.events.includes('knowledge/attest') && !f.events.includes('submit'))
}
for (const origin of ['http://tracker', 'https://user@tracker', 'https://tracker/redirect']) {
  assert.throws(() => createTracker({ origin, ca: 'unused', token: secret }), { code: 'invalid_input' })
}
console.log('M15 SDK: scoped Smelter, Lode and Shnir references, redaction and mismatch checks OK')
