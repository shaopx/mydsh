import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { eventKey, openArchive, recordId, referenceFromTurn } from './archive.mjs'
import { tableId } from './protocol.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'training' }
const enabledAt = '2026-12-01T00:00:00.000Z'
const identity = {
  source: 'training-warehouse', environment: 'training', dialect: 'postgres',
  namespace: [{ name: 'dwd', quoted: false }], table: { name: 'loan_contract', quoted: false },
}

function turn(sessionId, turnNo, endSeq, time = '2026-12-01T08:00:00.000Z') {
  return { type: 'turn/end', sessionId, turn: turnNo, endSeq, time, reason: { kind: 'completed' } }
}

async function directory(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'analyst-archive-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function kinds(rows) {
  return rows.map(row => row.header.kind).sort()
}

test('a logged turn/end is archived once and internal work is ignored', async t => {
  const dir = await directory(t)
  const queue = await openArchive(dir, scope, { enabledAt })
  const event = referenceFromTurn('demo-session', {
    type: 'turn/end', seq: 42, time: Date.parse('2026-12-01T08:00:00.000Z'),
    data: { turn: 3, reason: { kind: 'completed' } },
  })
  assert.equal((await queue.accept(event)).status, 'queued')
  assert.equal((await queue.accept({ ...event, purpose: 'compaction' })).status, 'ignored')
  assert.equal((await queue.accept({ ...event, internal: true, purpose: 'title' })).status, 'ignored')
  const reply = '原聊天答复'
  await queue.drain()
  assert.equal(reply, '原聊天答复')
  const rows = await queue.repository.list()
  assert.deepEqual(kinds(rows), ['evidence', 'task'])
  assert.match(rows.find(row => row.header.kind === 'task').body, /待补写/)
  assert.equal((await queue.accept(event)).status, 'duplicate')
})

test('the same turn, a later turn, and a missed earlier turn each leave one evidence', async t => {
  const dir = await directory(t)
  const queue = await openArchive(dir, scope, { enabledAt })
  const first = turn('demo-session', 1, 20)
  assert.equal((await queue.accept(first)).status, 'queued')
  assert.equal((await queue.accept(first)).status, 'duplicate')
  await queue.accept(turn('demo-session', 2, 30))
  await queue.drain()
  await queue.accept(turn('demo-session', 1, 10))
  await queue.drain()
  const rows = await queue.repository.list()
  assert.equal(rows.filter(row => row.header.kind === 'evidence').length, 3)
  const state = await queue.inspect()
  assert.equal(state.pending.length, 0)
  assert.equal(state.cursors['demo-session'], 30)
  assert.equal(new Set(state.done).size, 3)
})

test('two workspaces can archive at the same time without mixing notes', async t => {
  const leftDir = await directory(t)
  const rightDir = await directory(t)
  const right = { ...scope, workspace: 'collections' }
  const [leftQueue, rightQueue] = await Promise.all([
    openArchive(leftDir, scope, { enabledAt }),
    openArchive(rightDir, right, { enabledAt }),
  ])
  await Promise.all([
    leftQueue.accept(turn('demo-session', 1, 10)).then(() => leftQueue.drain()),
    rightQueue.accept(turn('demo-session', 1, 10)).then(() => rightQueue.drain()),
  ])
  const left = await leftQueue.repository.list()
  const other = await rightQueue.repository.list()
  assert.ok(left.every(row => row.header.scope.workspace === 'loan-risk'))
  assert.ok(other.every(row => row.header.scope.workspace === 'collections'))
  assert.equal(left.length, 2)
  assert.equal(other.length, 2)
})

test('a crash after the task write resumes at the cursor and does not duplicate it', async t => {
  const dir = await directory(t)
  const event = turn('demo-session', 1, 10)
  const crashing = await openArchive(dir, scope, { enabledAt, crashBeforeCursor: true })
  await crashing.accept(event)
  await assert.rejects(crashing.drain(), { code: 'CRASH' })
  assert.equal((await crashing.repository.list()).filter(row => row.header.kind === 'task').length, 1)
  assert.equal((await crashing.inspect()).cursors['demo-session'], undefined)
  const resumed = await openArchive(dir, scope, { enabledAt: '2026-12-02T00:00:00.000Z' })
  await resumed.drain()
  const rows = await resumed.repository.list()
  assert.equal(rows.filter(row => row.header.kind === 'task').length, 1)
  assert.equal(rows.filter(row => row.header.kind === 'evidence').length, 1)
  assert.equal((await resumed.inspect()).cursors['demo-session'], 10)
  assert.equal((await resumed.inspect()).enabledAt, enabledAt)
})

test('a crash between the task and the table card finishes both exactly once', async t => {
  const dir = await directory(t)
  const event = turn('demo-session', 4, 40)
  const table = tableId(identity)
  const archive = recorded => {
    const evidence = recordId('evidence', scope, recorded)
    const task = recordId('task', scope, recorded)
    const date = recorded.time.slice(0, 10)
    const human = '## 我的补充\n\n'
    return [
      {
        header: {
          version: 1, kind: 'task', id: task, title: '核对渠道逾期率', scope, date, status: 'pending',
          facts: [{ claim: '本轮已经结束，笔记待补写。', state: 'pending', evidence: [evidence], asOf: date, scope }],
        },
        body: human, generated: '待补写。\n', fields: ['title', 'date', 'status', 'facts'],
      },
      {
        header: {
          version: 1, kind: 'table', id: table, title: '合同主表', scope, date, identity,
          columns: [{ name: 'channel_code', type: 'varchar', meaning: null, state: 'pending' }],
        },
        body: human, generated: '字段来自本轮引用。\n', fields: ['title', 'date', 'columns'],
      },
    ]
  }
  const crashing = await openArchive(dir, scope, { enabledAt, archive, crashAfterPuts: 1 })
  await crashing.accept(event)
  await assert.rejects(crashing.drain(), { code: 'CRASH' })
  assert.deepEqual(kinds(await crashing.repository.list()), ['task'])
  const resumed = await openArchive(dir, scope, { enabledAt, archive })
  await resumed.drain()
  assert.deepEqual(kinds(await resumed.repository.list()), ['table', 'task'])
  assert.equal((await resumed.repository.list()).length, 2)
})

test('model and disk failures stay queued until a bounded retry or a manual retry', async t => {
  const dir = await directory(t)
  let offline = true
  let full = true
  const queue = await openArchive(dir, scope, {
    enabledAt,
    maxAttempts: 1,
    archive(event) {
      if (event.sessionId === 'offline' && offline) throw Object.assign(new Error('offline'), { code: 'MODEL_OFFLINE' })
      if (event.sessionId === 'disk') return [{
        header: {
          version: 1, kind: 'evidence', id: recordId('evidence', scope, event), title: '轮次结束',
          scope, date: '2026-12-01', session: event.sessionId, turn: event.turn, seq: event.endSeq,
        },
        body: '## 我的补充\n\n', generated: '待补写。\n', fields: ['title', 'date', 'session', 'turn', 'seq'],
      }]
      return []
    },
    atomic: async (path, data, options) => {
      if (full && eventKey(scope, turn('disk', 1, 2)) && path.endsWith('.md') && !path.includes(sep + '.state' + sep))
        throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      await writeFileAtomic(path, data, options)
    },
  })
  const reply = await (async () => {
    await queue.accept(turn('offline', 1, 1))
    const work = queue.drain()
    return { reply: '原聊天答复', work }
  })()
  assert.equal(reply.reply, '原聊天答复')
  await reply.work
  assert.equal((await queue.inspect()).pending[0].status, 'needs-retry')
  await queue.accept(turn('disk', 1, 2))
  await queue.drain()
  assert.equal((await queue.inspect()).pending.find(job => job.event.sessionId === 'disk').error, 'ENOSPC')
  offline = false
  full = false
  await queue.retry((await queue.inspect()).pending.find(job => job.event.sessionId === 'offline').key)
  await queue.retry((await queue.inspect()).pending.find(job => job.event.sessionId === 'disk').key)
  await queue.drain()
  assert.equal((await queue.inspect()).pending.length, 0)
  assert.equal((await queue.repository.list()).length, 1)
})

test('a full batch keeps the extra turn, and history import is an explicit range', async t => {
  const dir = await directory(t)
  const queue = await openArchive(dir, scope, { enabledAt, capacity: 1 })
  await queue.accept(turn('demo-session', 1, 10))
  await queue.accept(turn('demo-session', 2, 20))
  assert.deepEqual((await queue.inspect()).pending.map(job => job.status), ['ready', 'waiting'])
  await queue.drain()
  assert.equal((await queue.inspect()).pending.length, 1)
  await queue.drain()
  assert.equal((await queue.inspect()).pending.length, 0)
  const early = turn('demo-session', 3, 5, '2020-01-01T00:00:00.000Z')
  assert.equal((await queue.accept(early)).status, 'ignored')
  await assert.rejects(queue.importHistory({ events: [early] }), /workspace and a time range/)
  await queue.importHistory({
    workspace: scope.workspace,
    from: '2020-01-01T00:00:00.000Z',
    to: '2020-01-02T00:00:00.000Z',
    events: [early],
  })
  await queue.drain()
  assert.equal((await queue.repository.list()).filter(row => row.header.seq === 5).length, 1)
})

test('closing the queue cancels the current job and the next open can finish it', async t => {
  const dir = await directory(t)
  const waiting = await openArchive(dir, scope, {
    enabledAt,
    archive(_event, { signal }) {
      return new Promise((_resolve, reject) => {
        let settled = false
        const abort = () => {
          if (settled) return
          settled = true
          reject(Object.assign(new Error('aborted'), { code: 'ABORT' }))
        }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })
    },
  })
  await waiting.accept(turn('demo-session', 1, 10))
  const work = waiting.drain()
  waiting.close()
  await assert.rejects(work, { code: 'ABORT' })
  assert.equal((await waiting.repository.list()).length, 0)
  assert.equal((await waiting.inspect()).pending.length, 1)
  await assert.rejects(waiting.accept(turn('demo-session', 2, 11)), /closed/)
  const resumed = await openArchive(dir, scope, { enabledAt })
  await resumed.drain()
  assert.equal((await resumed.repository.list()).filter(row => row.header.kind === 'evidence').length, 1)
})

test('a conflicting event waits for review across restart without advancing the cursor', async t => {
  const dir = await directory(t)
  const event = turn('conflict',1,10)
  const initial = await openArchive(dir,scope,{enabledAt})
  await initial.accept(event)
  await initial.drain()
  const row = (await initial.repository.list()).find(item => item.header.kind === 'task')
  const archive = () => [{...row,baseVersion:'stale',generated:'changed'}]
  const queue = await openArchive(dir,scope,{archive,enabledAt})
  await queue.accept(turn('conflict',2,20))
  await queue.drain()
  const job = (await queue.inspect()).pending[0]
  assert.equal(job.status,'needs-review')
  const reopened = await openArchive(dir,scope,{archive,enabledAt})
  await reopened.drain()
  assert.equal((await reopened.inspect()).cursors.conflict,10)
  await reopened.retry(job.key)
  await reopened.drain()
  assert.deepEqual(await reopened.repository.ownedDrafts(row.header.id),[job.draft])
})
