import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { draftTableCard } from './cards.mjs'
import { planCitations, writeTrace } from './cite.mjs'
import { openDesk } from './manage.mjs'
import { parseQueryEvidence } from './query.mjs'
import { searchRecords } from './search.mjs'
import { rollup } from './topic.mjs'

const sentinel = 'SENTINEL-991-SECRET'
const scope = { user: 'demo', workspace: 'loan-risk', environment: 'production' }
const training = { ...scope, environment: 'training' }
const identity = {
  source: 'risk-warehouse', environment: 'production', dialect: 'postgres',
  namespace: [{ name: 'dwd', quoted: false }], table: { name: 'loan_contract', quoted: false },
}

function turn(sessionId, endSeq) {
  return { type: 'turn/end', sessionId, turn: endSeq, endSeq, time: '2026-12-01T08:00:00.000Z', reason: { kind: 'completed' } }
}

async function filesOf(dir) {
  const found = []
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else found.push(await readFile(path, 'utf8').catch(() => ''))
    }
  }
  await walk(dir)
  return found.join('\n')
}

test('session A records a card, session B searches, and session C cites nothing', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'analyst-flow-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const prod = await openDesk(dir, scope, { enabledAt: '2026-12-01T00:00:00Z', workspaces: { 'loan-risk': 'detail' } })
  const receipt = parseQueryEvidence({
    connection: { source: 'risk-warehouse', environment: 'production', dialect: 'postgres', canRead: true, canWrite: false, password: sentinel },
    rows: [{ name: sentinel }],
    statements: [{ sql: "SELECT c.channel_code FROM dwd.loan_contract c WHERE c.id = '" + sentinel + "'", ok: true }],
  })
  assert.equal(JSON.stringify(receipt).includes(sentinel), false)
  await prod.capture(turn('session-a', 1), { question: '上季度各渠道车贷逾期里出现 ' + sentinel })
  await prod.capture(turn('session-a', 2), { question: '请继续看展期样本' })
  const task = (await prod.timeline()).tasks[0]
  const evidence = (await prod.repository.list()).find(row => row.header.kind === 'evidence')
  const card = draftTableCard(scope, evidence.header.id, identity, 'CREATE TABLE dwd.loan_contract (contract_id varchar, channel_code varchar)', '2026-12-01')
  card.header.aliases = ['车贷合同']
  card.header.tags = ['车贷', '渠道']
  card.header.lifecycle = 'current'
  await prod.repository.put({ header: card.header, body: card.body }, null, { generated: card.generated, fields: card.fields })
  const row = await prod.repository.read(task.id)
  await writeFile(row.path, (await readFile(row.path, 'utf8')).replace(row.header.title, '分析师改定的标题') + '\n现场补充了一句。\n', 'utf8')
  const restarted = await openDesk(dir, scope)
  const edited = await restarted.repository.read(task.id)
  assert.equal(edited.header.title, '分析师改定的标题')
  assert.match(edited.body, /现场补充了一句/)
  const testCopy = {
    header: { ...card.header, id: 'table-testcopy0000000000000000000001', scope: training, identity: { ...identity, environment: 'training', source: 'training-warehouse' } },
    path: '/training/copy.md',
  }
  const prodCard = await restarted.repository.read(card.header.id)
  const hits = searchRecords([prodCard, testCopy], '上季度各渠道车贷逾期', scope)
  assert.equal(hits.some(hit => hit.id === card.header.id), true)
  assert.equal(hits.some(hit => hit.scope?.environment === 'training' || hit.id === testCopy.header.id), false)
  const closed = await planCitations({
    mode: 'off',
    hits: [{ id: card.header.id, excerpt: sentinel, environment: 'production', allowedEnvironment: 'production' }],
    remainingTokens: 128_000,
  })
  await writeTrace(dir, 'session-c', 1, closed)
  assert.equal(JSON.stringify(closed).includes(sentinel), false)
  const done = Array.from({ length: 5 }, (_item, index) => ({
    header: { id: 'task-flow0000000' + index, title: index === 0 ? '32K 时发生溢出' : '已完成事项 ' + index, status: 'completed', scope, facts: [] },
  }))
  const topic = rollup({ tasks: done, topic: null, now: '2026-12-02T00:00:00.000Z' })
  assert.equal(topic.records[0].header.kind, 'topic')
  await restarted.repository.put({ header: topic.records[0].header, body: '## 我的补充\n\n' }, null, { generated: topic.records[0].generated, fields: topic.records[0].fields })
  const removal = await restarted.removeRecord(task.id)
  assert.match(removal.notice, /会话/)
  assert.equal(await restarted.repository.read(task.id), null)
  assert.equal((await filesOf(dir)).includes(sentinel), false)
})
