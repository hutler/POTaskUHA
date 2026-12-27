import { fault } from './tracker.mjs'

const smelterFields = ['instance_id', 'project', 'pipeline_id', 'run_id', 'attempt_id', 'path', 'sha256']
const lodeFields = ['instance_id', 'depot', 'revision', 'path', 'lode_id']
const shnirFields = ['instance_id', 'project', 'issue_id']

function reference(source, fields) {
  const ref = {}
  for (const field of fields) {
    const value = source[field]
    if (field === 'revision') {
      if (!Number.isSafeInteger(value) || value < 1) throw fault('invalid_input')
    } else if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
      throw fault('invalid_input')
    }
    ref[field] = value
  }
  if (ref.path && (/[\\?#:]/.test(ref.path) || ref.path.split('/').some(s => ['', '.', '..'].includes(s)))) {
    throw fault('invalid_input')
  }
  return Object.freeze(ref)
}

function compare(ref, observed) {
  if (Object.keys(ref).some(k => ref[k] !== observed?.[k])) throw fault('source_mismatch')
}

async function optional(client, kind, expected, fields) {
  if (!expected || !client[kind]) return
  const ref = reference(expected, fields)
  let actual
  try {
    actual = await client[kind](ref)
  } catch (error) {
    if (['forbidden', 'not_found', 'unauthenticated', 'source_unavailable'].includes(error?.code)) return
    throw error
  }
  if (actual?.allowed !== true) return
  compare(ref, kind === 'lode' ? { ...actual, lode_id: actual['X-Lode-Id'] } : actual)
  // Only pass the checked reference. Never forward Shnir payloads, logs or images.
  return ref
}

// The tracker fact and the independent SHARillA reader must agree. A package
// name is not an artifact path, so the latter always needs an explicit source.
export async function sources({ knowledge, smelter, lode, shnir }, fact) {
  const refs = {}
  if (smelter) {
    const ref = reference(smelter, smelterFields)
    if (!/^[0-9a-f]{64}$/.test(ref.sha256)) throw fault('invalid_input')
    const source = fact?.source
    if (!fact || !['package', 'verify_in', 'observed_in'].includes(fact.kind)
        || fact.id !== smelter.evidence_id || source?.origin !== 'smelter'
        || source.quality !== 'confirmed') throw fault('stale_evidence')
    const { path, ...metadata } = ref
    compare(metadata, {
      instance_id: source.instance, project: source.project, pipeline_id: source.pipeline_id,
      run_id: source.run_id, attempt_id: source.attempt_id, sha256: source.package?.sha256,
    })
    if (source.package.path !== undefined && source.package.path !== path) throw fault('source_mismatch')
    const observed = await knowledge.smelter(ref)
    if (observed?.allowed !== true) throw fault('source_unavailable')
    compare(ref, observed)
    refs.smelter = ref
  }
  const revision = await optional(knowledge, 'lode', lode, lodeFields)
  const issue = await optional(knowledge, 'shnir', shnir, shnirFields)
  if (revision) refs.lode = revision
  if (issue) refs.shnir = issue
  return refs
}
