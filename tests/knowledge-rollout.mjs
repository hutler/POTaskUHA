import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { get, post, server, stopChild, startServer } from './e2e.mjs'

// Real tracker, simulated peer. Reverting to an earlier mode must not resurrect its consent.
export async function verifyRollout({ editor, p, card, task, links, pairing, settings, config,
  pair, peerCall, projects, drafts, editorBinding, getCalls, setBinding }) {
  const restart = async overrides => {
    await stopChild(server)
    writeFileSync(settings, JSON.stringify({ ...config, version: 1, ...overrides }))
    await startServer()
  }
  drafts.enabled = true
  const forbidden = { fail: 'not_found' }
  const caps = () => get('/capabilities?project_id=' + p.id, editor.token)
  const preview = (subject, intent) => peerCall('task.preview', { ...subject, task_id: task.id, intent })
  let previous = editorBinding
  for (const mode of ['read', 'links', 'drafts']) {
    await restart({ mode })
    assert.equal((await get(pairing, editor.token)).state, 'unpaired')
    assert.equal((await preview(previous, 'read')).result, 'unavailable')
    assert.equal((await preview(editorBinding, 'read')).result, 'unavailable')
    const manage = mode !== 'read'
    assert.equal((await caps()).operations.includes('knowledge.handoff'), manage)
    const inbound = await peerCall('capabilities', {})
    assert.equal(inbound.data.operations.includes('knowledge.assignment_check'), mode === 'drafts')
    previous = await pair(editor)
    setBinding(previous)
    const list = await get(links, editor.token)
    assert.equal(list.can_manage, manage)
    assert(list.items.length > 0)
    assert.equal((await preview(previous, 'read')).result, 'ok')
    assert.equal((await preview(previous, 'manage')).result, manage ? 'ok' : 'unavailable')
    const before = getCalls()
    if (!manage) {
      const { revision } = await get(card, editor.token)
      await post(links + '/handoffs', editor.token, { intent: 'link' }, { revision, ...forbidden })
    }
    if (mode !== 'drafts') {
      await get(links + '/live?link_revision=1&revision=9&assignment_id=other', editor.token, forbidden)
    }
    assert.equal(getCalls(), before)
  }
  await restart({ version: 2 })
  assert(!('knowledge' in await projects(editor.token)))
  assert.equal((await get(card, editor.token)).id, task.id)
  await get(links, editor.token, forbidden)
  console.log('M16 rollout: staged authorization, fresh consent and incompatible configuration OK')
}
