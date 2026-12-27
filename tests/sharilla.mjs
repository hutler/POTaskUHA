// A13 reads only disposable local fixtures. Never print HTTP payloads or exceptions.
import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { assertPreviewResponse, assertTaskPreview } from './sharilla-contract.mjs'
import { withSharillaStand } from './sharilla-stand.mjs'

const api = '/api/v1'
const pages = api + '/pages'
let stage = 'setup'

function check(condition) {
  if (!condition) throw new Error('check_failed')
}

function body({ status, json }) {
  if ([401, 403, 404].includes(status)) throw new Error('unavailable')
  check(status === 200 && json)
  return json
}

function data(reply) {
  const envelope = body(reply)
  if (envelope.schema_version !== 1) throw new Error('unsupported_version')
  check(envelope.request_id && envelope.data)
  return envelope.data
}

async function expectFailure(action, expected) {
  try {
    await action()
  } catch (error) {
    if (error.message === expected || error.code === expected) return
    throw error
  }
  throw new Error('unexpected_success')
}

// RC3 fallback is confined to this local test. No Task fields are copied implicitly.
async function readTask(stand, preview, supportsPreview = preview) {
  const { project, task, trackerGet } = stand
  const identity = data(await trackerGet(api + '/whoami'))
  check(identity.kind === 'human' && !identity.admin && identity.user_id)
  const projects = data(await trackerGet(api + '/projects')).items
  const allowed = projects.find(p => p.id === project.id && !p.archived)
  if (!allowed) throw new Error('unavailable')
  check(allowed.key === project.key && !projects.some(p => p.id === stand.otherProject.id))
  const { operations } = data(await trackerGet(api + '/capabilities?project_id=' + allowed.id))
  check(operations.includes('task.get') && operations.includes('task.preview') === supportsPreview)
  const path = api + '/projects/' + allowed.id + '/tasks/'
  const read = async ref => {
    const reply = await trackerGet(path + encodeURIComponent(ref) + (preview ? '/preview' : ''))
    if (preview) return assertPreviewResponse(body(reply))
    const full = data(reply)
    check(!full.archived && full.description && full.comments.length > 0)
    return assertTaskPreview({
      project_id: allowed.id, project_key: allowed.key, task_id: full.id, task_key: full.key,
      title: full.title, status: full.status, revision: full.revision,
    })
  }
  const byKey = await read(task.key)
  check(byKey.project_id === allowed.id && byKey.project_key === allowed.key
    && byKey.task_id === task.id && byKey.task_key === task.key)
  check(isDeepStrictEqual(byKey, await read(byKey.task_id)))
  if (preview) {
    for (const ref of [task.key, task.id]) {
      const cli = stand.cli(['--project', allowed.id, '--task', ref, 'task', 'preview'])
      check(isDeepStrictEqual(byKey, assertTaskPreview(cli)))
    }
  }
  return byKey
}

async function readRevision(get, id, expected) {
  const listed = body(await get(pages)).pages.find(item => item.id === id)
  if (!listed) throw new Error('unavailable')
  const current = body(await get(pages + '/' + encodeURIComponent(id)))
  check(current.id === id && Number.isSafeInteger(current.revision) && current.revision > 0)
  if (current.revision !== listed.revision || current.revision !== expected) {
    throw new Error('revision_changed')
  }
  return current.revision
}

async function exercise(potask, sharilla, preview) {
  const start = performance.now()
  let directory
  stage = 'startup'
  const result = await withSharillaStand({ potask, sharilla }, async stand => {
    const { versions, page, pagesGet, trackerGet, project, task, otherProject, otherTask } = stand
    directory = stand.temp
    if (!preview) check(versions.potask === '1.0.0-rc.3')
    stage = 'task'
    const brief = await readTask(stand, preview)
    if (preview) check(isDeepStrictEqual(brief, await readTask(stand, false, true)))
    const card = (p, ref) => api + '/projects/' + p.id + '/tasks/' + ref + (preview ? '/preview' : '')
    stage = 'isolation'
    for (const path of [card(otherProject, otherTask.id), card(project, otherTask.key)]) {
      await expectFailure(async () => body(await trackerGet(path)), 'unavailable')
    }
    stage = 'page'
    await readRevision(pagesGet, page.id, page.revision)
    await expectFailure(() => readRevision(path => pagesGet(path, { invalid: true }),
      page.id, page.revision), 'unavailable')
    stage = 'revision'
    const edited = await stand.changePage()
    await expectFailure(() => readRevision(pagesGet, page.id, page.revision), 'revision_changed')
    await readRevision(pagesGet, page.id, edited.revision)
    // M01 silently returns the current page even if the caller asks for the old revision.
    const probe = body(await pagesGet(pages + '/' + page.id + '?revision=' + page.revision))
    check(probe.id === page.id && probe.revision === edited.revision && probe.revision !== page.revision)

    stage = 'offline'
    await stand.stopSharilla()
    await expectFailure(() => readRevision(pagesGet, page.id, edited.revision), 'ECONNREFUSED')
    check(isDeepStrictEqual(brief, await readTask(stand, preview)))
    stage = 'revocation'
    await stand.revoke()
    await expectFailure(() => readTask(stand, preview), 'unavailable')
    await expectFailure(async () => body(await trackerGet(card(project, task.id))), 'unavailable')
    stage = 'cleanup'
    // IDs are random per independent installation. Compare the stable fixture fields only.
    const { project_key, task_key, title, status, revision } = brief
    return { versions, fixture: { project_key, task_key, title, status, revision } }
  })
  check(directory && !existsSync(directory))
  console.log(JSON.stringify({
    versions: result.versions, operation: preview ? 'task.preview' : 'task.get',
    isolation: 'ok', revision: 'revision_changed', historical_read: false,
    invalid_key: 'unavailable', offline: 'ok', revoked: 'unavailable', cleanup: 'ok',
    elapsed_ms: Math.round(performance.now() - start),
  }))
  return result.fixture
}

const [, , baseline, sharilla, candidate] = process.argv
if (!baseline || !sharilla || process.argv.length > 5) {
  console.error('Usage: node tests/sharilla.mjs <potask-rc3> <sharilla-m01> [potask-m13]')
  process.exitCode = 2
} else {
  try {
    const original = await exercise(baseline, sharilla, false)
    if (candidate) {
      const current = await exercise(candidate, sharilla, true)
      stage = 'comparison'
      check(isDeepStrictEqual(original, current))
      console.log('A13 OK: RC3 and M13 agree on the permitted task fields')
    } else {
      console.log('RC3 baseline only, M13 comparison not run')
    }
  } catch (error) {
    const known = ['unavailable', 'unsupported_version', 'revision_changed', 'invalid_task_preview',
      'invalid_preview_response', 'unexpected_success', 'timeout']
    const timedOut = error.code === 'ETIMEDOUT' || error.message.startsWith('HTTP timeout:')
    const failure = timedOut ? 'timeout' : known.includes(error.message) ? error.message : 'check_failed'
    console.error(JSON.stringify({ stage, failure }))
    process.exitCode = 1
  }
}
