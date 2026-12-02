import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openArchive } from './archive.mjs'
import { createDrafter, draftTurn, planMerge, planSplit, reviewedSummary, withSummary } from './draft.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'training' }
const enabledAt = '2026-12-01T00:00:00.000Z'

function turn(sessionId, turnNo, endSeq, reasonKind = 'completed') {
  return {
    type: 'turn/end', sessionId, turn: turnNo, endSeq,
    time: '2026-12-01T08:00:00.000Z', reason: { kind: reasonKind },
  }
}

async function open(t, transcripts) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'analyst-draft-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let queue
  const archive = createDrafter({
    scope,
    transcript: async event => transcripts[event.sessionId + ':' + event.endSeq],
    readTask: id => queue.repository.read(id),
  })
  queue = await openArchive(dir, scope, { enabledAt, archive })
  return queue
}

async function run(queue, event) {
  assert.equal((await queue.accept(event)).status, 'queued')
  await queue.drain()
  const tasks = (await queue.repository.list()).filter(row => row.header.kind === 'task')
  return tasks
}

function taskFor(tasks, sessionId) {
  const found = tasks.filter(row => row.header.session === sessionId)
  assert.equal(found.length, 1)
  return found[0]
}

test('a question becomes a short pending note and keeps a later turn on the same task', async t => {
  const queue = await open(t, {
    'demo-session:10': { question: '上季度各渠道的车贷逾期表现如何' },
    'demo-session:20': { question: '请继续看展期样本' },
  })
  const first = await run(queue, turn('demo-session', 1, 10))
  assert.equal(first.length, 1)
  assert.equal(first[0].header.status, 'pending')
  assert.match(first[0].body, /用户提问：上季度各渠道的车贷逾期表现如何/)
  const edited = await queue.repository.put(
    { header: { ...first[0].header, title: '分析师改定的标题' }, body: first[0].body },
    first[0].version,
    { fields: ['title'] },
  )
  assert.equal(edited.status, 'saved')
  const second = await run(queue, turn('demo-session', 2, 20))
  assert.equal(second.length, 1)
  assert.equal(second[0].header.id, first[0].header.id)
  assert.equal(second[0].header.title, '分析师改定的标题')
  assert.equal(second[0].header.facts.length, 2)
  assert.equal((await queue.repository.list()).filter(row => row.header.kind === 'evidence').length, 2)
})

test('failure, an unsupported completion, and an unverified edit stay distinct from confirmed facts', async t => {
  const samples = {
    'fail:1': { question: '查渠道逾期', actions: [{ name: 'query', ok: false, summary: "id = 'secret-value'" }] },
    'claim:2': { question: '导出月报', assistant: '已经完成，结果已证实。' },
    'edit:3': { question: '改了观察日过滤', actions: [{ name: 'edit', ok: true }], verified: false },
    'suspect:4': { question: '用户怀疑逾期口径，联系人 13812345678' },
  }
  const queue = await open(t, samples)
  const failed = taskFor(await run(queue, turn('fail', 1, 1, 'error')), 'fail')
  assert.equal(failed.header.status, 'failed')
  assert.match(failed.header.facts.at(-1).claim, /没有成功/)
  assert.equal(failed.header.facts.at(-1).state, 'pending')
  assert.doesNotMatch(JSON.stringify(await queue.repository.list()), /secret-value/)

  const claimed = taskFor(await run(queue, turn('claim', 1, 2)), 'claim')
  assert.equal(claimed.header.status, 'pending')
  assert.match(claimed.header.facts.at(-1).claim, /没有成功的工具证据/)
  assert.equal(claimed.header.facts.at(-1).state, 'pending')
  assert.throws(
    () => reviewedSummary(claimed.header.facts.at(-1).evidence[0] + ' 查询成功，结论已证实。', draftTurn(scope, {
      sessionId: 'claim', turn: 1, endSeq: 2, time: '2026-12-01T08:00:00.000Z', reasonKind: 'completed',
    }, samples['claim:2'])),
    /success without evidence/,
  )

  const edited = taskFor(await run(queue, turn('edit', 1, 3)), 'edit')
  assert.match(edited.header.facts.at(-1).claim, /待现场验证/)
  assert.notEqual(edited.header.facts.at(-1).state, 'confirmed')

  const suspected = taskFor(await run(queue, turn('suspect', 1, 4)), 'suspect')
  assert.match(suspected.header.facts.at(-1).claim, /怀疑/)
  assert.doesNotMatch(suspected.header.facts.at(-1).claim, /已证实|13812345678/)
  assert.equal(suspected.header.facts.at(-1).state, 'pending')
})

test('a checked summary can be attached, and merge or split keeps the cited facts', async t => {
  const event = { sessionId: 'demo-session', turn: 1, endSeq: 10, time: '2026-12-01T08:00:00.000Z', reasonKind: 'completed' }
  const draft = draftTurn(scope, event, {
    question: '核对渠道逾期率',
    actions: [{ name: 'query', ok: true, summary: '返回合同数' }],
    delivery: true,
  })
  assert.equal(draft.records[1].header.status, 'completed')
  assert.equal(draft.records[1].header.facts[0].state, 'pending')
  const cited = withSummary(draft, draft.evidenceIds[0] + ' 沿用合同数口径。')
  assert.match(cited.records[1].generated, /沿用合同数口径/)
  assert.equal(cited.records[1].header.facts[0].state, 'pending')
  assert.throws(() => reviewedSummary('evidence-unknown1 沿用合同数口径。', draft), /unknown evidence/)

  const queue = await open(t, {
    'left:1': { question: '任务甲', fresh: true },
    'left:2': { question: '任务乙', fresh: true },
  })
  const first = (await run(queue, turn('left', 1, 1)))[0]
  const both = await run(queue, turn('left', 1, 2))
  assert.equal(both.length, 2)
  const second = both.find(row => row.header.id !== first.header.id)
  const [kept, cancelled] = planMerge(scope, first, second, '2026-12-01')
  await queue.repository.put({ header: kept.header, body: kept.body }, first.version, { fields: kept.fields })
  await queue.repository.put({ header: cancelled.header, body: cancelled.body }, second.version, { fields: cancelled.fields })
  const merged = await queue.repository.read(first.header.id)
  const retired = await queue.repository.read(second.header.id)
  assert.equal(merged.header.facts.length, 2)
  assert.equal(retired.header.status, 'cancelled')
  const [staying, split] = planSplit(scope, merged, [merged.header.facts[1].evidence[0]], '拆出的展期问题', '2026-12-02')
  await queue.repository.put({ header: staying.header, body: staying.body }, merged.version, { generated: staying.generated, fields: staying.fields })
  await queue.repository.put({ header: split.header, body: split.body }, null, { generated: split.generated, fields: split.fields })
  const created = await queue.repository.read(split.header.id)
  assert.equal(created.header.splitFrom, first.header.id)
  assert.equal(created.header.facts.length, 1)
  assert.equal((await queue.repository.read(first.header.id)).header.facts.length, 1)
})
