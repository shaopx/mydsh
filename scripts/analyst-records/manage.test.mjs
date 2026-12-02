import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openDesk, validateRecordRoot } from './manage.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'training' }

function turn(sessionId, endSeq) {
  return { type: 'turn/end', sessionId, turn: endSeq, endSeq, time: '2026-12-01T08:00:00.000Z', reason: { kind: 'completed' } }
}

async function opened(t, options = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'analyst-desk-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, book: await openDesk(dir, scope, { enabledAt: '2026-12-01T00:00:00Z', workspaces: { 'loan-risk': 'detail' }, ...options }) }
}

test('path checks accept an absolute directory and reject Windows names and traversal', () => {
  assert.equal(validateRecordRoot('/Users/demo/records', 'darwin'), '/Users/demo/records')
  assert.throws(() => validateRecordRoot('records', 'darwin'), /absolute/)
  assert.throws(() => validateRecordRoot('/Users/demo/../outside', 'darwin'), /leaves/)
  assert.equal(validateRecordRoot('D:\\records\\notes', 'win32'), 'D:\\records\\notes')
  assert.throws(() => validateRecordRoot('D:\\records\\CON', 'win32'), /windows/)
  assert.throws(() => validateRecordRoot('D:\\records\\file:name', 'win32'), /windows/)
  assert.throws(() => validateRecordRoot('D:\\records\\..\\outside', 'win32'), /leaves/)
})

test('a disabled workspace writes nothing, a renamed note stays findable, and deletion survives a replay', async t => {
  const { dir, book } = await opened(t)
  const closed = await openDesk(dir, { ...scope, workspace: 'other-book' })
  assert.equal((await closed.capture(turn('other', 1), { question: '不应写入' })).status, 'disabled')
  assert.equal((await closed.timeline()).tasks.length, 0)
  const saved = await book.capture(turn('demo-session', 1), { question: '核对渠道逾期率' })
  assert.equal(saved.status, 'queued')
  const task = (await book.timeline()).tasks[0]
  const row = await book.repository.read(task.id)
  await book.repository.put({ header: { ...row.header, title: '分析师改定的标题' }, body: row.body }, row.version, { fields: ['title'] })
  const renamed = await book.repository.read(task.id)
  assert.equal(renamed.header.title, '分析师改定的标题')
  assert.equal(renamed.header.session, 'demo-session')
  assert.equal(await book.openPath(task.id) === null, false)
  const removal = await book.removeRecord(task.id)
  assert.match(removal.notice, /会话/)
  const replay = await book.capture(turn('demo-session', 1), { question: '核对渠道逾期率' })
  assert.equal(replay.status, 'duplicate')
  assert.equal(await book.repository.read(task.id), null)
  assert.equal((await book.repository.put({ header: row.header, body: row.body }, null)).status, 'deleted')
  const reopened = await openDesk(dir, scope, { enabledAt: '2026-12-01T00:00:00Z', workspaces: { 'loan-risk': 'off' } })
  assert.equal((await reopened.timeline()).tasks.length, 0)
  const text = await readFile(renamed.path, 'utf8').catch(error => error.code)
  assert.equal(text, 'ENOENT')
})

test('title-only mode redacts a sensitive title, and turning recording off stops new notes', async t => {
  const { dir, book } = await opened(t, { enabledAt: '2026-12-01T00:00:00Z', workspaces: { 'loan-risk': 'title' } })
  await book.capture(turn('demo-session', 1), { question: '联系人 13812345678 的逾期' })
  const files = await book.repository.list()
  assert.equal(JSON.stringify(files).includes('13812345678'), false)
  assert.equal(files.some(file => file.header.kind === 'task'), true)
  await book.setEnabled(false)
  await book.capture(turn('demo-session', 2), { question: '下一轮' })
  const stopped = await openDesk(dir, scope)
  assert.equal(await stopped.mode(), 'off')
  assert.equal((await stopped.timeline()).tasks.length, 1)
})

test('explicit preferences are stored apart from tasks, and merge updates the evidence link', async t => {
  const { book } = await opened(t)
  await book.capture(turn('left', 1), { question: '任务甲', fresh: true })
  await book.capture(turn('left', 2), { question: '任务乙', fresh: true })
  assert.equal((await book.remember({ text: '这次用 HTML', evidenceId: 'evidence-0042', explicit: false })).status, 'declined')
  const tasks = await book.timeline()
  const evidence = (await book.repository.list()).find(row => row.header.kind === 'evidence')
  const remembered = await book.remember({ text: '渠道按放款时点归属', evidenceId: evidence.header.id, explicit: true })
  assert.equal(remembered.status, 'saved')
  assert.equal((await book.repository.list()).filter(row => row.header.kind === 'preference').length, 1)
  const [primary, secondary] = tasks.tasks
  await book.merge(primary.id, secondary.id, '2026-12-02')
  const linked = await book.repository.read(evidence.header.id)
  assert.equal(linked.header.tasks.includes(primary.id), true)
  const kept = await book.repository.read(primary.id)
  const moved = kept.header.facts.at(-1).evidence[0]
  if (moved && moved !== evidence.header.id) {
    const created = await book.split(primary.id, [moved], '拆出的问题', '2026-12-03')
    assert.equal((await book.repository.read(created.created)).header.splitFrom, primary.id)
  }
})

test('a fresh task remains active across a restart and malformed Markdown stays isolated', async t => {
  const {dir,book} = await opened(t)
  await book.capture(turn('s',1),{question:'任务甲'})
  await book.startNew('s')
  await book.capture(turn('s',2),{question:'任务乙'})
  const resumed = await openDesk(dir,scope,{workspaces:{'loan-risk':'detail'}})
  const broken = join(dir,'编辑中.md')
  await writeFile(broken,'---\nversion: [\n---\n')
  await resumed.capture(turn('s',3),{question:'继续乙'})
  const tasks = (await resumed.timeline()).tasks
  assert.equal(tasks.length,2)
  const b = await resumed.repository.read(tasks.find(row => row.title === '任务乙').id)
  assert.match(b.body,/继续乙/)
  assert.deepEqual(await resumed.repository.diagnostics(),[{path:broken,reason:'invalid-markdown-record'}])
})

test('deletion targets draft ownership and preserves a referring draft from another scope', async t => {
  const {dir,book} = await opened(t)
  await book.capture(turn('s',1),{question:'任务甲'})
  const task = (await book.timeline()).tasks[0]
  const row = await book.repository.read(task.id)
  const own = await book.repository.put(row,null)
  const otherScope = {...scope, environment:'other'}
  const other = await openDesk(dir,otherScope)
  const foreign = {...row, header:{...row.header,id:'task-othr',scope:otherScope},body:'关联 '+task.id}
  await other.repository.put(foreign,null)
  const draft = await other.repository.put(foreign,null)
  await book.removeRecord(task.id)
  await assert.rejects(readFile(own.draft),{code:'ENOENT'})
  assert.match(await readFile(draft.draft,'utf8'),new RegExp(task.id))
})

test('queued input survives restart; a legacy reference waits until its session source is available', async t => {
  const {openArchive} = await import('./archive.mjs')
  const {dir} = await opened(t)
  const settings = {enabledAt:'2026-12-01T00:00:00Z',workspaces:{'loan-risk':'detail'}}
  const queue = await openArchive(dir,scope,settings)
  await queue.accept(turn('s',1),{question:'重启前的问题',fresh:true})
  await queue.accept(turn('s',2))
  const book = await openDesk(dir,scope,settings)
  await book.resume()
  const partial = await queue.inspect()
  assert.equal(partial.cursors.s,1)
  assert.equal(partial.pending[0].error,'SOURCE_UNAVAILABLE')
  const reopened = await openDesk(dir,scope,{...settings,readTurn:async (requested,event) => {
    assert.deepEqual(requested,scope)
    assert.equal(event.endSeq,2)
    return {question:'日志恢复的后续问题'}
  }})
  await reopened.resume()
  const [task] = (await reopened.timeline()).tasks
  assert.equal(task.title,'重启前的问题')
  assert.match((await reopened.repository.read(task.id)).body,/日志恢复的后续问题/)
  assert.equal((await queue.inspect()).pending.length,0)
})
