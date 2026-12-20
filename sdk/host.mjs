// Standalone interpreter. No plug-in code, JS expressions, files or network access.
import { createHash } from 'node:crypto'

export const maxPackage = 65536
const maxText = 16384
const bytes = (s) => Buffer.byteLength(s, 'utf8')
export const digest = (raw) => createHash('sha256').update(raw).digest('hex')
export class SdkError extends Error {
  constructor(code, field, exitCode = 2) {
    super(code)
    this.code = code
    this.field = field
    this.exitCode = exitCode
  }
}
export function check(ok, field, code = 'invalid_package', status = 2) {
  if (!ok) throw new SdkError(code, field, status)
}
export function fail(error) {
  const err = error instanceof SdkError ? error : new SdkError('io_error', 'file', 1)
  console.log(JSON.stringify({ ok: false, error: { code: err.code, field: err.field } }))
  process.exitCode = err.exitCode
}

export function parseJSON(raw, unsignedIntegers = false) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
    // Rust's u64 wire fields reject decimal and exponent syntax even if the
    // value happens to be integral. Check the original spelling, not a coerced JS number.
    const result = JSON.parse(text, unsignedIntegers ? (_, value, context) => {
      if (typeof value === 'number') check(/^[0-9]+$/.test(context.source), 'integer')
      return value
    } : undefined)
    // JSON.parse alone accepts a repeated key. Track the keys in each object,
    // including equivalent escaped spellings, before trusting the result.
    const stack = []
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
      if (token[0] === '{') stack.push(new Set())
      else if (token[0] === '}') stack.pop()
      else if (token[0].endsWith(':')) {
        const name = JSON.parse(token[0].slice(0, -1))
        const names = stack.at(-1)
        check(!names.has(name), 'duplicate_key')
        names.add(name)
      }
    }
    return result
  } catch (e) {
    if (e instanceof SdkError) throw e
    throw new SdkError('invalid_package', 'json')
  }
}

function keys(obj, field, required, optional = []) {
  const allowed = [...required, ...optional]
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    required.every((k) => Object.hasOwn(obj, k)) &&
    Object.keys(obj).every((k) => allowed.includes(k)), field)
}
function word(s, field) {
  check(typeof s === 'string' && s.isWellFormed() && /\P{White_Space}/u.test(s) &&
    bytes(s) <= 256 && !/\p{Cc}/u.test(s), field)
}
function text(s, field) {
  check(typeof s === 'string' && s.isWellFormed() && /\P{White_Space}/u.test(s) && !s.includes('\0'), field)
  check(bytes(s) <= maxText, field, 'budget_exceeded')
}
function platform(name) {
  return /^(win64|windows-x64)$/i.test(name) ? 'win64' : name
}

const aliases = /\{\{(task_key|platform|sha256|attempt_id|candidate_id)\}\}/g
const permissions = ['task.read', 'build.summary', 'proposal.create']
function validateManifest(m, template) {
  keys(m, 'manifest', ['api', 'id', 'version', 'mode', 'on', 'requires', 'when', 'propose'])
  check(typeof m.api === 'number', 'api')
  check(m.api === 1, 'api', 'incompatible_api')
  word(m.id, 'id')
  check(m.id.length <= 64 && /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(m.id), 'id')
  word(m.version, 'version')
  check(/^(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5})){2}$/.test(m.version), 'version')
  check(['rule', 'external'].includes(m.mode), 'mode')
  check(m.on === 'build.linked', 'on')
  const cond = m.when
  if (cond && typeof cond === 'object') check(Object.keys(cond).length <= 32, 'when', 'budget_exceeded')
  keys(cond, 'when', ['platform', 'task_type', 'provenance'], ['priority'])
  for (const [k, v] of Object.entries(cond)) word(v, 'when.' + k)
  check(cond.provenance === 'confirmed', 'when.provenance')
  const required = Object.hasOwn(cond, 'priority') ? [...permissions, 'task.priority'] : permissions
  check(Array.isArray(m.requires) && m.requires.every((item) => typeof item === 'string'), 'requires')
  check(m.requires.length === required.length &&
    required.every((k) => m.requires.includes(k)), 'requires', 'permission_denied')
  keys(m.propose, 'propose', ['kind', 'template'])
  check(typeof m.propose.kind === 'string', 'propose.kind')
  check(m.propose.kind === 'comment.add', 'propose.kind', 'invalid_action')
  const name = m.propose.template
  word(name, 'propose.template')
  check(name.length <= 64 && /^[a-z][a-z0-9-]*$/.test(name), 'propose.template')
  text(template, 'template')
  check(!/[{}]/.test(template.replace(aliases, '')), 'template')
}

const strings = ['event_id', 'project_id', 'task_id', 'occurred_at', 'candidate_id',
  'task_key', 'task_type', 'platform', 'provenance']
function validateEvent(e) {
  keys(e, 'event', [...strings, 'schema_version', 'sequence', 'kind', 'revision'],
    ['sha256', 'attempt_id', 'priority'])
  check(e.schema_version === 1 && e.kind === 'build.linked', 'event.kind')
  for (const k of ['sequence', 'revision']) check(Number.isSafeInteger(e[k]) && e[k] > 0, 'event.' + k)
  for (const k of strings) word(e[k], 'event.' + k)
  if (Object.hasOwn(e, 'priority')) word(e.priority, 'event.priority')
  if (e.attempt_id != null) word(e.attempt_id, 'event.attempt_id')
  if (e.sha256 != null) check(typeof e.sha256 === 'string' && /^[a-f0-9]{64}$/.test(e.sha256), 'event.sha256')
}

// Evaluation is one pass. Substitution values can never introduce another placeholder.
export function evaluate(pkg, event, project) {
  validateEvent(event)
  const when = pkg.manifest.when
  check(!Object.hasOwn(event, 'priority') || Object.hasOwn(when, 'priority'), 'event.priority')
  if (event.project_id !== project || !event.sha256 || !event.attempt_id ||
    event.provenance !== when.provenance || event.task_type !== when.task_type ||
    platform(event.platform) !== platform(when.platform) ||
    (Object.hasOwn(when, 'priority') && event.priority !== when.priority)) return null
  const result = pkg.template.replace(aliases, (_, k) => k === 'platform' ? platform(event.platform) : event[k])
  text(result, 'result')
  return result
}

export function testPackage(raw) {
  check(raw.byteLength <= maxPackage, 'package_json', 'budget_exceeded')
  const pkg = parseJSON(raw, true)
  keys(pkg, 'package', ['manifest', 'template', 'tests'])
  validateManifest(pkg.manifest, pkg.template)
  check(Array.isArray(pkg.tests), 'tests')
  check(pkg.tests.length <= 32, 'tests', 'budget_exceeded')
  const results = pkg.tests.map((test, i) => {
    keys(test, 'tests.' + i, ['event', 'expected'])
    const value = evaluate(pkg, test.event, 'tide')
    check(value === test.expected, 'tests.' + i + '.expected', 'test_failed')
    return value
  })
  check(results.some((s) => s !== null), 'tests', 'test_failed')
  return { pkg, results, sha256: digest(raw) }
}

// Each replay is one project and installation version. Fixtures in testPackage
// are independent; live batches instead suppress repeated successful proposals.
export function replay(pkg, events, project) {
  word(project, 'project')
  check(Array.isArray(events), 'events')
  const accepted = new Set()
  return events.map((e) => {
    const value = evaluate(pkg, e, project)
    if (value === null || accepted.has(e.event_id)) return null
    accepted.add(e.event_id)
    return value
  })
}
