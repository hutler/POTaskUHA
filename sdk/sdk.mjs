import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { archive, contracts } from './bundle.mjs'
import { readBounded, readPackage } from './files.mjs'
import { check, digest, fail, parseJSON, replay, SdkError, testPackage } from './host.mjs'

const root = import.meta.dirname
const commands = [
  'init NEW_DIR [--external]', 'test FILE_OR_DIR', 'pack FILE_OR_DIR NEW_FILE',
  'replay FILE_OR_DIR --project ID --events JSON_FILE', 'bundle NEW_ZIP',
]
function create(target, raw) {
  try {
    writeFileSync(target, raw, { flag: 'wx' })
  } catch (e) {
    if (e.code === 'EEXIST') throw new SdkError('already_exists', 'output', 5)
    throw e
  }
}
function main([command, ...args]) {
  if (!command || command === '--help') return { version: '0.8.0', commands }
  const options = command === 'init' ? { external: { type: 'boolean' } } :
    command === 'replay' ? { project: { type: 'string' }, events: { type: 'string' } } : {}
  let opts
  try { opts = parseArgs({ args, options, allowPositionals: true }) }
  catch { throw new SdkError('invalid_arguments', 'options') }
  const { positionals, values } = opts
  const [source, target] = positionals
  check(positionals.length === (command === 'pack' ? 2 : 1), 'arguments', 'invalid_arguments')
  if (command === 'bundle') {
    const zip = archive()
    create(source, zip)
    return { sha256: digest(zip), bytes: zip.length }
  }
  if (command === 'init') {
    const mode = values.external ? 'external' : 'rule'
    const sample = readPackage(join(root, 'examples', mode))
    const { pkg } = testPackage(sample)
    try { mkdirSync(source) }
    catch (e) {
      if (e.code === 'EEXIST') throw new SdkError('already_exists', 'output', 5)
      throw e
    }
    mkdirSync(join(source, 'v1'))
    for (const name of contracts) copyFileSync(join(root, name), join(source, name))
    create(join(source, 'extension.json'), sample)
    return { id: pkg.manifest.id, mode }
  }
  check(['test', 'replay', 'pack'].includes(command), 'command', 'invalid_arguments')
  const raw = readPackage(source)
  const { pkg, results, sha256 } = testPackage(raw)
  if (command === 'test') return { results, sha256 }
  if (command === 'replay') {
    check(values.project && values.events, 'options', 'invalid_arguments')
    const events = parseJSON(readBounded(values.events, 1 << 20))
    return { results: replay(pkg, events, values.project), sha256 }
  }
  create(target, raw)
  return { id: pkg.manifest.id, version: pkg.manifest.version, sha256, bytes: raw.length }
}
try {
  console.log(JSON.stringify({ ok: true, ...main(process.argv.slice(2)) }))
} catch (e) {
  fail(e)
}
