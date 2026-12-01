import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openRepository } from './repository.mjs'
import { parseRecord } from './protocol.mjs'
import { writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'

const fixture = new URL('../../mydocs/architecture/analyst-records/examples/task-7bd2.md',import.meta.url)
const source = parseRecord(await readFile(fixture,'utf8'))
const {scope,id} = source.header
async function setup(t, options={}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'analyst-store-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return {dir,store:await openRepository(dir,scope,{enabled:true,...options})}
}
test('editor changes create a review draft, fresh updates retain manual sections and extensions',async t=>{
  const {store} = await setup(t)
  const initial = await store.put(source,null)
  const edited = (await readFile(initial.path,'utf8')).replace('version: 1','version: 1\nmanualKey: 中文')+'\n## 编辑者\n保留这段。\n'
  await writeFile(initial.path,edited)
  const conflict = await store.put(source,initial.version,{generated:'新发现'})
  assert.equal(conflict.status,'conflict')
  const draft = parseRecord(await readFile(conflict.draft,'utf8'))
  assert.equal(draft.header.conflictBase,initial.version)
  assert.match(draft.body,/新发现/)
  assert.equal(await readFile(initial.path,'utf8'),edited)
  const fresh = await store.read(id)
  const update = await store.put(source,fresh.version,{generated:'第二次'})
  const final = await store.read(id)
  assert.equal(final.header.manualKey,'中文')
  assert.match(final.body,/保留这段。/)
  assert.match(final.body,/第二次/)
  assert.equal((await store.put(source,update.version,{generated:'第二次'})).version,update.version)
})
test('moves rebuild by id and a tombstone suppresses replay after restart',async t=>{
  const {dir,store}=await setup(t)
  const {path}=await store.put(source,null)
  await rename(path,join(dir,'分析师自定.md'))
  assert.equal((await store.list())[0].path,join(dir,'分析师自定.md'))
  await store.remove(id)
  const reopened=await openRepository(dir,scope,{enabled:true})
  assert.equal(await reopened.read(id),null)
  assert.equal((await reopened.put(source,null)).status,'deleted')
})
test('disabled scopes, other environments, redirections and unowned documents cannot be written',async t=>{
  const {dir,store}=await setup(t)
  await assert.rejects(openRepository(dir,scope),/disabled/)
  await assert.rejects(store.put({...source,header:{...source.header,scope:{...scope,environment:'prod'}}},null),/scope/)
  await symlink(await realpath(tmpdir()),join(dir,'任务'),'dir')
  await assert.rejects(store.put(source,null),/redirected/)
  await rm(join(dir,'任务'))
  const {path}=await store.put(source,null)
  const future=(await readFile(path,'utf8')).replace('version: 1','version: 2')
  await writeFile(path,future)
  assert.equal((await store.put(source,null)).status,'conflict')
  assert.equal(await readFile(path,'utf8'),future)
})
for(const code of ['ENOSPC','EROFS']) test('a failed replacement preserves a recoverable revision: '+code,async t=>{
  let fail=false
  const {dir,store}=await setup(t,{atomic:async(path,data,options)=>{
    if(fail && !path.includes('.state')) throw Object.assign(new Error(code),{code})
    await writeFileAtomic(path,data,options)
  }})
  const {version,path}=await store.put(source,null)
  const original=await readFile(path,'utf8')
  fail=true
  await assert.rejects(store.put(source,version,{generated:'new'}),{code})
  assert.equal(await readFile(path,'utf8'),original)
  assert.equal(await readFile(join(dir,'.state','history',id,version+'.md'),'utf8'),original)
})
test('competing writers create one original and one conflict',async t=>{
  const {dir,store}=await setup(t)
  const second=await openRepository(dir,scope,{enabled:true})
  const results=await Promise.all([store.put(source,null),second.put(source,null)])
  assert.deepEqual(results.map(x=>x.status).sort(),['conflict','saved'])
})
test('a lock left by an exited writer is reclaimed',async t=>{
  const {dir,store}=await setup(t)
  const child=spawn(process.execPath,['-e',"require('fs').writeFileSync(process.argv[1], String(process.pid)+String.fromCharCode(10))",join(dir,'.state','writer.lock')])
  assert.equal((await once(child,'exit'))[0],0)
  assert.equal((await store.put(source,null)).status,'saved')
})
test('an edit during preparation is detected after the backup',async t=>{
  let target
  const {store}=await setup(t,{atomic:async(path,data,options)=>{
    await writeFileAtomic(path,data,options)
    if(path.includes(join('.state','history'))) await writeFile(target,'编辑器保存的内容')
  }})
  const original=await store.put(source,null)
  target=original.path
  assert.equal((await store.put(source,original.version,{generated:'后台更新'})).status,'conflict')
  assert.equal(await readFile(target,'utf8'),'编辑器保存的内容')
})
