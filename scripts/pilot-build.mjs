// Called by smelter-game on the agent with the two checkouts as its inputs.
// Reuse the exact PE and PDB when the same package is exercised multiple times.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const [cmake, cache] = process.argv.slice(2)
const files = ['code/main.cpp','code/hardware.hpp','code/shader.hpp.in','code/CMakeLists.txt','assets/tide.hlsl']
const hash = createHash('sha256')
for (const file of files) hash.update(readFileSync(file))
const key = hash.digest('hex')
const proof = join(cache,'inputs.sha256')
if (!existsSync(proof)) {
  mkdirSync(cache)
  const src = join(cache,'src'), out = join(cache,'out')
  mkdirSync(src)
  for (const file of files) copyFileSync(file,join(src,file.split('/')[1]))
  const run = (...args) => execFileSync(cmake,args,{stdio:'inherit',windowsHide:true})
  run('-S',src,'-B',out,'-A','x64','-DCMAKE_CXX_FLAGS_RELWITHDEBINFO=/Zi /Od /DNDEBUG',
    '-DCMAKE_EXE_LINKER_FLAGS_RELWITHDEBINFO=/DEBUG:FULL /INCREMENTAL:NO')
  run('--build',out,'--config','RelWithDebInfo')
  writeFileSync(proof,key)
}
assert.equal(readFileSync(proof,'utf8'),key)
copyFileSync(join(cache,'scene.exe'),'scene.exe')
copyFileSync(join(cache,'out/toolchain.json'),'toolchain.json')
