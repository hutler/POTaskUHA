// Package only the listed files. The release host must match the target.
// No dependency fetches, external archiver, machine-local paths or wall clock in the ZIP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32 } from 'node:zlib'
import { archive as sdkArchive, contracts } from '../sdk/bundle.mjs'

const root = resolve(import.meta.dirname, '..')
const { values: args } = parseArgs({
  options: { binary: { type: 'string' }, out: { type: 'string' }, commit: { type: 'string' } },
})
assert(args.binary && args.out, 'Use node scripts/package.mjs --binary PATH --out DIRECTORY')
assert(
  ['win32', 'linux'].includes(process.platform) && process.arch === 'x64',
  'Require Windows or Linux x64',
)
const windows = process.platform === 'win32'
const binary = windows ? 'potask.exe' : 'potask'
const sdk = 'potask-sdk-0.8.0.zip'
const docs = [
  'BACKUP',
  'DEPLOY',
  'MAINTENANCE',
  'IMPORT',
  'SDK',
  'LOAD',
  'QUICKSTART',
  'API-M2',
  'PLANNING',
  'DELEGATION',
  'INTEGRATIONS',
  'QUALITY',
]
const examples = ['deploy', 'restore', 'update', 'approval']
const digest = (b) => createHash('sha256').update(b).digest('hex')
const json = (obj) => Buffer.from(JSON.stringify(obj, null, 2) + '\n')
const decode = (b) => new TextDecoder('utf-8', { fatal: true }).decode(b).replaceAll('\r\n', '\n')
const run = (file, argv, cwd = root) =>
  execFileSync(file, argv, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 48 * 1024 * 1024,
    timeout: 60000,
  }).trim()
function regular(path) {
  assert(lstatSync(path).isFile(), 'Expected a regular file')
  return readFileSync(path)
}
function projectText(name) {
  const path = join(root, name)
  assert.equal(realpathSync(path), path, 'Do not package linked files')
  let raw = decode(regular(path))
  assert(raw.trim() && !raw.includes('\0'), 'Empty or invalid text: ' + name)
  // The operator manual moves from docs/ to AGENTS.md at the root of the ZIP.
  if (name === 'docs/OPERATOR.md') {
    raw = raw.replace(/\]\(([A-Z-]+\.md)\)/g, '](docs/$1)').replaceAll('](../ops/examples/', '](examples/')
  }
  // Repository-only images, tests and schemas are not present in the distribution.
  if (name.startsWith('docs/') && name !== 'docs/OPERATOR.md' && name !== 'docs/SDK.md') {
    raw = raw.replace(/!?\[([^\]\n]+)\]\(([^)\n]+)\)/g, (link, label, target) => {
      if (
        target.startsWith('https://') ||
        target.startsWith('#') ||
        docs.some((doc) => doc + '.md' === target.split('#')[0])
      )
        return link
      return label + ' (в исходниках, «' + target + '»)'
    })
  }
  return Buffer.from(raw)
}
const host = run('rustc', ['-Vv']).match(/^host: ([\w-]+)$/m)?.[1]
assert(host?.startsWith(windows ? 'x86_64-pc-windows-' : 'x86_64-unknown-linux-'), 'Rust host mismatch')
const metadata = JSON.parse(
  run('cargo', ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', host]),
)
const version = metadata.packages.find((p) => p.name === 'potask' && !p.source)?.version
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
const commit = args.commit || process.env.GITHUB_SHA || run('git', ['rev-parse', '--verify', 'HEAD'])
assert.match(commit, /^[0-9a-f]{40}$/)
const filename = 'potask-' + version + '-' + process.platform + '-x64.zip'
const sumfile = filename + '.sha256'

// Preserve upstream copyright and attribution texts, including notices for
// bundled third-party code. Shared license texts are printed once per digest.
function notices() {
  const texts = new Map(),
    components = []
  const remember = (file, body) => {
    const text = body.trimEnd() + '\n'
    assert(text.trim() && !text.includes('\0'), 'Invalid notice: ' + file)
    const sha256 = digest(text)
    texts.set(sha256, text)
    return { file, sha256 }
  }
  function add(type, p, dir, extra = []) {
    const files = readdirSync(dir).filter((n) =>
      /^(?:licen[cs]e|notice|copyright|copying|unlicense|thirdpartynotice)/i.test(n),
    )
    files.push(...extra)
    let origin
    // The published impl crate omits the repository's two root license files.
    if (!files.length && type === 'cargo' && p.name === 'asn1-rs-impl' && p.version === '0.2.0') {
      const same = metadata.packages.find(
        (q) => q.name === 'asn1-rs' && q.repository === p.repository && q.source === p.source,
      )
      assert(same && p.license === 'MIT/Apache-2.0' && same.license === 'MIT OR Apache-2.0')
      origin = same.name + ' ' + same.version + ' (same upstream repository)'
      dir = dirname(same.manifest_path)
      files.push('LICENSE-APACHE', 'LICENSE-MIT')
    }
    assert(p.license && files.length, 'Missing license texts: ' + p.name + ' ' + p.version)
    const refs = files.sort().map((file) => remember(file, decode(regular(join(dir, file)))))
    components.push({ type, name: p.name, version: p.version, license: p.license, origin, notices: refs })
    if (p.name === 'libsqlite3-sys') {
      const source = decode(regular(join(dir, 'sqlite3', 'sqlite3.c')).subarray(0, 4096))
      const sqliteVersion = source.match(/\*\* version ([\d.]+)\s/)?.[1]
      const disclaimer = source.match(
        /\*\* The author disclaims copyright[\s\S]*?never taking more than you give\./,
      )?.[0]
      assert(sqliteVersion && disclaimer, 'Check bundled SQLite attribution')
      components.push({
        type: 'bundled',
        name: 'SQLite',
        version: sqliteVersion,
        license: 'Public domain',
        origin: p.name + ' ' + p.version,
        notices: [remember('sqlite3/sqlite3.c', disclaimer)],
      })
    }
  }
  for (const p of metadata.packages) {
    if (!p.source) {
      assert.equal(p.license, 'MIT')
      continue
    }
    assert(p.source.startsWith('registry+'), 'Unexpected dependency source')
    const extra =
      p.name === 'ring'
        ? [
            'third_party/fiat/LICENSE',
            'src/polyfill/once_cell/LICENSE-APACHE',
            'src/polyfill/once_cell/LICENSE-MIT',
          ]
        : []
    add('cargo', p, dirname(p.manifest_path), extra)
  }
  const lock = JSON.parse(projectText('web/package-lock.json'))
  for (const [name, info] of Object.entries(lock.packages)) {
    if (!name) continue
    assert.match(name, /^node_modules\/[\w.-]+$/)
    const dir = join(root, 'web', name)
    const p = JSON.parse(regular(join(dir, 'package.json')))
    assert.equal('node_modules/' + p.name, name)
    assert.equal(p.version, info.version)
    assert.equal(p.license, info.license)
    add('npm', p, dir)
  }
  const key = (p) => p.type + '/' + p.name + '@' + p.version
  components.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  const body = ['POTaskUHA third-party notices', 'Includes build and test dependencies for ' + host + '.', '']
  for (const p of components) {
    body.push(key(p) + ' · ' + p.license)
    if (p.origin) body.push('  Text source: ' + p.origin)
    for (const ref of p.notices) body.push('  ' + ref.file + '  ' + ref.sha256)
  }
  for (const hash of [...texts.keys()].sort()) body.push('', '--- ' + hash + ' ---', '', texts.get(hash))
  return { 'licenses.json': json(components), 'THIRD-PARTY-NOTICES.txt': Buffer.from(body.join('\n')) }
}

// Classic ZIP, stored entries, UTF-8 filenames, DOS epoch and Unix permission bits.
function mode(name) {
  return name === 'potask' ? 0o755 : 0o644
}
function zip(files) {
  const entries = [],
    central = []
  let offset = 0
  const names = Object.keys(files).sort()
  for (const name of names) {
    const path = Buffer.from(name),
      raw = files[name]
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(33, 12)
    local.writeUInt32LE(crc32(raw), 14)
    local.writeUInt32LE(raw.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(path.length, 26)
    entries.push(local, path, raw)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(0x0314, 4)
    local.copy(header, 6, 4)
    header.writeUInt32LE((0o100000 + mode(name)) * 65536, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, path)
    offset += local.length + path.length + raw.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...entries, directory, end])
}

// Parse only the stored subset produced above or by sdk/bundle.mjs. A member
// is never written until both headers, its exact allowlisted name and CRC agree.
function readZip(bytes, allowed, unix) {
  const result = Object.create(null)
  const end = bytes.length - 22
  assert.equal(bytes.readUInt32LE(end), 0x06054b50)
  assert.equal(bytes.readUInt16LE(end + 8), allowed.length)
  assert.equal(bytes.readUInt16LE(end + 10), allowed.length)
  const base = bytes.readUInt32LE(end + 16)
  assert.equal(base + bytes.readUInt32LE(end + 12), end)
  let at = base,
    offset = 0
  for (let i = 0; i < allowed.length; i++) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50)
    assert.equal(bytes.readUInt32LE(at + 42), offset)
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50)
    assert(bytes.subarray(offset + 4, offset + 30).equals(bytes.subarray(at + 6, at + 32)))
    assert.equal(bytes.readUInt16LE(offset + 8), 0)
    const n = bytes.readUInt16LE(at + 28)
    const path = bytes.subarray(at + 46, at + 46 + n)
    assert(path.equals(bytes.subarray(offset + 30, offset + 30 + n)))
    const name = path.toString('utf8')
    assert(allowed.includes(name) && !Object.hasOwn(result, name), 'Unexpected or duplicate entry')
    if (unix) assert.equal(bytes.readUInt32LE(at + 38) >>> 16, 0o100000 + mode(name))
    const length = bytes.readUInt32LE(at + 20)
    assert.equal(length, bytes.readUInt32LE(at + 24))
    offset += 30 + n
    const body = bytes.subarray(offset, offset + length)
    assert.equal(body.length, length)
    assert.equal(crc32(body), bytes.readUInt32LE(at + 16))
    result[name] = body
    offset += length
    at += 46 + n
  }
  assert.equal(offset, base)
  assert.equal(at, end)
  return result
}

function checkContent(name, bytes) {
  const raw = bytes.toString('latin1')
  const privatePath =
    /(?:[A-Za-z]:[\\/](?:Users|Documents and Settings)|\/home|\/Users)[\\/][^\0\n\\/]{1,128}[\\/]/i
  const marker =
    /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|github_pat_[\w]{45,}|gh[pousr]_[\w]{35,}|xox[baprs]-[\w-]{25,}|https?:\/\/[^\s\x00-\x1f/@:]+:[^\s\x00-\x1f/@]+@|Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,}|BEGIN BEADS CODEX SETUP|CODEX_THREAD_ID|OPENAI_API_KEY\s*=)/i
  // Never write a matched path, secret or the surrounding bytes to a build log.
  const path = privatePath.exec(raw)
  if (path) {
    const tail = raw.slice(path.index + path[0].length)
    const kind = tail.startsWith('.cargo/') ? 'Cargo' : tail.startsWith('.rustup/') ? 'Rust' : 'other'
    throw Error('Private path (' + kind + ') in ' + name + ' at offset ' + path.index)
  }
  const match = marker.exec(raw)
  if (match) {
    const kind = /^http/i.test(match[0]) ? 'URL' : /^-----/.test(match[0]) ? 'PEM' : 'token'
    throw Error('Credential marker (' + kind + ') in ' + name + ' at offset ' + match.index)
  }
  if (name === binary) {
    assert(!privatePath.test(bytes.toString('utf16le')), 'Private UTF-16 path in executable')
    if (root.length > 6)
      assert(
        !bytes.includes(Buffer.from(root)) && !bytes.includes(Buffer.from(root.replaceAll('\\', '/'))),
        'Build path leaked into executable',
      )
    if (windows) {
      assert.equal(raw.slice(0, 2), 'MZ')
      const pe = bytes.readUInt32LE(0x3c)
      assert.equal(bytes.readUInt32LE(pe), 0x4550)
      assert.equal(bytes.readUInt16LE(pe + 4), 0x8664)
    } else {
      assert.equal(bytes.readUInt32BE(), 0x7f454c46)
      assert.equal(bytes[4], 2)
      assert.equal(bytes.readUInt16LE(18), 62)
    }
  }
  if (name.startsWith('examples/')) {
    const value = JSON.parse(bytes)
    assert(value && typeof value === 'object' && !Array.isArray(value))
    assert(
      !/"(?:password|token|secret|private_key|activation_code)"\s*:\s*"[^"]+"|https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(
        raw,
      ),
      'Private settings in example',
    )
  }
}
function collect() {
  const files = {
    [binary]: regular(resolve(args.binary)),
    LICENSE: projectText('LICENSE'),
    'AGENTS.md': projectText('docs/OPERATOR.md'),
    [sdk]: sdkArchive(),
    ...notices(),
  }
  assert.match(files.LICENSE.toString(), /^MIT License/)
  for (const doc of docs) files['docs/' + doc + '.md'] = projectText('docs/' + doc + '.md')
  for (const name of examples)
    files['examples/' + name + '.json'] = projectText('ops/examples/' + name + '.json')
  const kit = readZip(
    files[sdk],
    [
      'LICENSE',
      'README.md',
      'sdk.mjs',
      'bundle.mjs',
      'files.mjs',
      'host.mjs',
      'external.mjs',
      'examples/rule/extension.json',
      'examples/external/extension.json',
      ...contracts,
    ],
    false,
  )
  assert(kit.LICENSE.equals(files.LICENSE) && kit['README.md'].equals(files['docs/SDK.md']))
  assert.match(kit['sdk.mjs'].toString(), /version: '0\.8\.0'/)
  for (const name of Object.keys(files)) checkContent(name, files[name])
  const hashes = Object.fromEntries(
    Object.keys(files)
      .sort()
      .map((name) => [name, digest(files[name])]),
  )
  files['manifest.json'] = json({
    format: 1,
    version,
    os: windows ? 'windows' : 'linux',
    arch: 'x86_64',
    schema: 6,
    min_schema: 1,
    binary: { name: binary, sha256: hashes[binary] },
    files: hashes,
    commit,
  })
  return files
}

function verifyDirectory(path, files) {
  assert(lstatSync(path).isDirectory(), 'Extraction target must be an unlinked directory')
  const expected = Object.keys(files).sort()
  const found = readdirSync(path, { recursive: true, withFileTypes: true })
  assert(found.every((entry) => !entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile())))
  assert.equal(found.filter((entry) => entry.isFile()).length, expected.length)
  for (const name of expected) {
    const dest = join(path, name)
    assert.equal(digest(regular(dest)), digest(files[name]), 'Content mismatch: ' + name)
    if (!windows) assert.equal(lstatSync(dest).mode & 0o777, mode(name))
  }
  assert.equal(run(join(path, binary), ['--version'], path), 'potask ' + version)
}
function packageRelease() {
  const out = resolve(args.out),
    files = collect()
  const bytes = zip(files)
  const sha = digest(bytes)
  const sums = Buffer.from(sha + '  ' + filename + '\n')
  mkdirSync(out, { recursive: true })
  const target = join(out, 'extracted')
  if ([filename, sumfile, 'extracted'].some((name) => existsSync(join(out, name)))) {
    assert.equal(
      digest(regular(join(out, filename))),
      sha,
      'Candidate already exists and differs. Use a new --out directory.',
    )
    assert(regular(join(out, sumfile)).equals(sums))
    verifyDirectory(target, files)
    return sha
  }
  const stage = mkdtempSync(join(out, '.package-'))
  try {
    const path = join(stage, filename)
    const write = (file, data) => writeFileSync(file, data, { flag: 'wx' })
    write(path, bytes)
    write(join(stage, sumfile), sums)
    const stored = regular(path)
    assert.equal(digest(stored), sha)
    assert(regular(join(stage, sumfile)).equals(sums))
    const extracted = readZip(stored, Object.keys(files), true)
    const manifest = JSON.parse(extracted['manifest.json'])
    assert.deepEqual(
      Object.keys(manifest.files).sort(),
      Object.keys(files)
        .filter((name) => name !== 'manifest.json')
        .sort(),
    )
    for (const [name, hash] of Object.entries(manifest.files)) assert.equal(digest(extracted[name]), hash)
    const dir = join(stage, 'extracted')
    for (const [name, data] of Object.entries(extracted)) {
      const dest = join(dir, name)
      mkdirSync(dirname(dest), { recursive: true })
      write(dest, data)
      if (!windows) chmodSync(dest, mode(name))
    }
    verifyDirectory(dir, files)
    for (const name of ['extracted', filename, sumfile]) renameSync(join(stage, name), join(out, name))
  } finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 5 })
  }
  return sha
}
const sha256 = packageRelease()
const manifest_sha256 = digest(regular(join(resolve(args.out), 'extracted', 'manifest.json')))
console.log(JSON.stringify({ version, commit, filename, sha256, manifest_sha256 }))
