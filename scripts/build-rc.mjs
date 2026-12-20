// Build from locked sources. Rust panic locations and PDB references must
// never embed the build account or its home directory in the distributed file.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const windows = process.platform === 'win32'
const home = homedir()
const cwd = process.cwd()
const cargo = resolve(process.env.CARGO_HOME || join(home,'.cargo'))
const flags = [
  '--remap-path-prefix=' + home + '=/build',
  '--remap-path-prefix=' + cargo + '=/cargo',
  '--remap-path-prefix=' + cwd + '=/workspace',
]
if (windows) flags.push('-Clink-arg=/PDBALTPATH:%_PDB%', '-Clink-arg=/Brepro')
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') }
if (!windows) env.CFLAGS = ['-ffile-prefix-map='+home+'=/build','-ffile-prefix-map='+cwd+'=/workspace'].join(' ')
const host = execFileSync('rustc',['-Vv'],{encoding:'utf8'}).match(/^host: ([\w-]+)$/m)[1]
execFileSync('cargo',['metadata','--locked','--format-version','1','--filter-platform',host],{stdio:['ignore','ignore','inherit']})
execFileSync('cargo', ['build','--release','--locked','-p','potask'], { env, stdio:'inherit' })
const bin = resolve('target/release',windows?'potask.exe':'potask')
const bytes = readFileSync(bin)
for (const path of [home,cwd,cargo]) {
  for (const s of [path, path.replaceAll('\\','/')]) {
    if (bytes.includes(s) || bytes.includes(Buffer.from(s, 'utf16le'))) {
      throw Error('A private build path was found in the candidate')
    }
  }
}
console.log(execFileSync(bin,['--version'],{encoding:'utf8'}).trim(),process.platform,bytes.length,'bytes')
