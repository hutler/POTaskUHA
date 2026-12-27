import { createHash } from 'node:crypto'
import { fault } from './tracker.mjs'
import { sources } from './sources.mjs'

export { createTracker } from './tracker.mjs'

const report = 'Проверка завершена. Требуется решение ответственного.'
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const revision = value => Number.isSafeInteger(value) && value > 0

// Stable UUIDv8 per operation. Keep the run UUID across recovery, never the proof.
function operationKey(run, operation) {
  const bytes = createHash('sha256').update(run + '/' + operation).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 128
  bytes[8] = (bytes[8] & 63) | 128
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

// A single retry with unchanged arguments, only when delivery was ambiguous.
async function write(send, check) {
  try { return await send() } catch (error) {
    if (error?.code !== 'response_lost') throw error
    if (check) await check()
    return send()
  }
}

async function context(get, task, evidence) {
  if (evidence && !id(evidence.evidence_id)) throw fault('invalid_input')
  const seen = new Set()
  let version
  let cursor = ''
  for (;;) {
    const page = await get('/tasks/' + task + '/context' + (cursor ? '?cursor=' + cursor : ''))
    if (page?.task_id !== task || !revision(page.revision) || !Array.isArray(page.facts)) {
      throw fault('invalid_response')
    }
    version ??= page.revision
    if (version !== page.revision) throw fault('revision_conflict')
    if (!evidence) return { task_revision: version }
    const fact = page.facts.find(item => item.id === evidence.evidence_id)
    if (fact) return { task_revision: version, fact }
    cursor = page.next_cursor
    if (!page.truncated || !id(cursor) || seen.has(cursor)) throw fault('stale_evidence')
    seen.add(cursor)
  }
}

function running(job, assignment, generation) {
  if (job?.id !== assignment.id || job.task_id !== assignment.task_id
      || job.agent_id !== assignment.designated || job.status !== 'running'
      || !revision(job.generation) || job.generation !== generation
      || !(Date.parse(job.lease_until) > Date.now())) throw fault('lease_lost')
}

async function execute(options) {
  const { tracker, knowledge, project_id, task_id, assignment_id, page_id, base_revision,
    link_id, link_revision, run_id, patch, smelter } = options
  if (![project_id, task_id, assignment_id, page_id, link_id].every(id)
      || !revision(base_revision) || !revision(link_revision)
      || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(run_id)) throw fault('invalid_input')
  const key = op => operationKey(run_id, op)
  const base = '/api/v1/projects/' + project_id
  const get = path => tracker({ method: 'GET', path: base + path })
  const post = (action, body, check) => write(() => tracker({
    method: 'POST', path: base + '/assignments/' + assignment_id + '/' + action,
    key: key(action), body,
  }), check)
  const current = async () => {
    const { items } = await get('/assignments?task_id=' + task_id)
    const job = items.find(item => item.id === assignment_id)
    if (job?.task_id !== task_id || !id(job.designated) || job.agent_id !== job.designated) {
      throw fault('not_found')
    }
    return job
  }
  const job = await current()
  if (job.status === 'submitted') {
    if (job.result !== report || !revision(job.generation)) throw fault('lease_lost')
    return { status: 'submitted', generation: job.generation }
  }
  if (!['queued', 'running'].includes(job.status)) throw fault('lease_lost')
  const claim = await post('claim', {})
  const { generation, agent_id } = claim
  running(claim, job, generation)
  if (job.status === 'running' && job.generation !== generation) throw fault('lease_lost')
  const { task_revision, fact } = await context(get, task_id, smelter)
  const page = await knowledge.read({ page_id, revision: base_revision })
  if (page?.id !== page_id || page.revision !== base_revision || typeof page.body !== 'string') {
    throw fault('revision_conflict')
  }
  const diff = typeof patch === 'function' ? await patch({ body: page.body }) : patch
  if (typeof diff !== 'string' || !diff.trim()) throw fault('invalid_input')
  const refs = await sources(options, fact)
  running(claim, job, generation)
  const lease = await post('renew', { generation })
  running(lease, job, generation)
  const scope = Object.freeze({ project_id, task_id, task_revision, assignment_id, generation,
    agent_id, page_id, base_revision, link_id, link_revision })
  const { challenge_id } = await write(() => knowledge.challenge(scope, key('challenge')))
  if (!id(challenge_id)) throw fault('invalid_response')
  running(lease, job, generation)
  const { attestation, expires_at } = await post('knowledge/attest', { generation, task_revision, challenge_id })
  if (typeof attestation !== 'string' || !attestation || !revision(expires_at)
      || expires_at > Math.floor(Date.now() / 1000) + 60
      || expires_at * 1000 > Date.parse(lease.lease_until)) throw fault('invalid_response')
  const draft = Object.freeze({ ...scope, challenge_id, attestation, patch: diff, ...refs })
  const saved = await write(() => {
    running(lease, job, generation)
    if (expires_at * 1000 <= Date.now()) throw fault('proof_expired')
    return knowledge.prepare(draft, key('prepare'))
  })
  if (!id(saved?.draft_id)) throw fault('invalid_response')

  // Only a confirmed immutable draft can precede submit, which ends the lease.
  running(lease, job, generation)
  const result = await post('submit', { generation, result: report }, async () => {
    const check = await current()
    if (check.generation !== generation || check.agent_id !== agent_id) throw fault('lease_lost')
    if (check.status !== 'submitted') running(check, job, generation)
  })
  if (result?.id !== assignment_id || result.task_id !== task_id || result.agent_id !== agent_id
      || result.generation !== generation || result.status !== 'submitted' || result.result !== report) {
    throw fault('invalid_response')
  }
  return { status: 'submitted', generation }
}

export async function runKnowledgeAgent(options) {
  try { return await execute(options) } catch (error) { throw fault(error?.code) }
}
