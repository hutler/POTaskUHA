// A15.3: each case gets a distinct task, assignment and page on two real services.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTracker, runKnowledgeAgent } from '../sdk/examples/knowledge-agent/index.mjs'
import { address, ca, get, guardSecret, post } from './e2e.mjs'

export async function verifyDecisions({ localRequest, rpc, api, issuer, reviewer, base, p, owner, editor }) {
  const agent = await post(base + '/agents', owner, {
    name: 'Documentation',
    scopes: ['task.context', 'assignment.list', 'assignment.claim', 'assignment.renew',
      'assignment.submit', 'knowledge.attest', 'proposal.create'],
  })
  guardSecret(agent.token)
  const tracker = createTracker({ origin: 'https://' + address, ca, token: agent.token })
  async function l2(session, body, op = '', idempotencyKey) {
    const reply = await localRequest('/api/v1/l2' + op, { method: 'POST', session, body, idempotencyKey })
    assert.equal(reply.status, 200, 'L2 ' + (op || body.action) + ' HTTP ' + reply.status)
    return reply.json
  }
  async function scenario(first, publish, comment) {
    const task = await post(base + '/tasks', owner, { title: 'Review ' + randomUUID() })
    const card = base + '/tasks/' + task.id
    const initialQA = await get(card + '/qa', owner)
    const page = await api('/api/v1/pages', { base_revision: 0, title: 'Article ' + randomUUID(), body: 'Initial' })
    const read = () => api('/api/v1/pages/' + page.id, undefined, reviewer)
    const { url } = await post(card + '/knowledge/handoffs', editor.token, { intent: 'link' }, { revision: task.revision })
    const handoff_id = new URL(url).pathname.split('/').at(-1)
    await rpc(reviewer, 'review', { handoff_id })
    const { link_id, link_revision } = await rpc(reviewer, 'decide', {
      handoff_id, page_id: page.id, mode: 'live', revision: page.revision,
    })
    const job = await post(card + '/assignments', owner, { goal: 'Clarify QA step', agent_id: agent.agent_id })
    const basis = { project_id: p.id, task_id: task.id, task_revision: task.revision, assignment_id: job.id,
      agent_id: agent.agent_id, page_id: page.id, base_revision: page.revision, link_id, link_revision }
    const { token, grant_id } = await l2(issuer, { action: 'grant', basis, ttl: 600 })
    guardSecret(token)
    const knowledge = Object.fromEntries(['read', 'challenge', 'prepare'].map(op =>
      [op, (body, key) => l2(token, body, '/' + op, key)]))
    const patch = 'Reviewed ' + randomUUID()
    const done = await runKnowledgeAgent({ ...basis, tracker, knowledge, run_id: randomUUID(), patch })
    assert.equal(done.status, 'submitted')
    const snapshot = await get(card + '/context', agent.token)
    const text = 'Check ' + randomUUID()
    const proposal = await post(card + '/proposals', agent.token, {
      assignment_id: job.id, evidence_ids: [snapshot.facts.find(fact => fact.kind === 'title').id],
      missing: snapshot.missing, hypothesis: 'Check the instruction', action: { kind: 'comment.add', text },
    }, { revision: snapshot.revision })
    const review = await l2(reviewer, { action: 'review', link_id, revision: page.revision, assignment_id: job.id })
    assert(review.after === patch)
    const documentKey = randomUUID(), commentKey = randomUUID()
    const decideDocument = () => l2(reviewer, { action: 'decide', draft_id: grant_id,
      digest: review.digest, accept: publish }, '', documentKey)
    const decideComment = () => post(base + '/proposals/' + proposal.id + '/decision', editor.token,
      comment ? { decision: 'accept' } : { decision: 'reject', reason: 'Unnecessary' }, { key: commentKey })
    const check = async (changed, posted) => {
      const current = await read()
      assert.equal(current.revision, changed ? 2 : 1)
      assert(current.body === (changed ? patch : page.body))
      const state = await get(card, owner)
      assert.equal(state.status, task.status)
      assert.deepEqual(await get(card + '/qa', owner), initialQA)
      assert.equal(state.comments.length, Number(posted))
      if (posted) assert(state.comments[0].body.includes(text))
    }
    await check(false, false)
    const actions = first === 'comment' ? [decideComment, decideDocument] : [decideDocument, decideComment]
    const before = await actions[0]()
    if (first === 'document') assert.equal(before.accepted, publish)
    else assert.equal(before.status, comment ? 'accepted' : 'rejected')
    await check(first === 'document' && publish, first === 'comment' && comment)
    const after = await actions[1]()
    if (first === 'comment') assert.equal(after.accepted, publish)
    else assert.equal(after.status, comment ? 'accepted' : 'rejected')
    assert.deepEqual(await actions[0](), before)
    assert.deepEqual(await actions[1](), after)
    await check(publish, comment)
    return { first, published: publish, commented: comment, revision: publish ? 2 : 1 }
  }
  const cases = []
  for (const [first, publish, comment] of [
    ['comment', true, true], ['document', true, true],
    ['comment', true, false], ['document', false, true],
  ]) cases.push(await scenario(first, publish, comment))
  return cases
}
