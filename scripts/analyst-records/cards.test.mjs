import assert from 'node:assert/strict'
import test from 'node:test'
import { addConflict, applyCatalog, draftTableCard, nextMetric, noteSample, parseDdl } from './cards.mjs'
import { formatRecord, parseRecord } from './protocol.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'training' }
const identity = {
  source: 'training-warehouse', environment: 'training', dialect: 'postgres',
  namespace: [{ name: 'dwd', quoted: false }], table: { name: 'loan_contract', quoted: false },
}
const evidence = 'evidence-0042'
const date = '2026-12-01'
const ddl = 'CREATE TABLE dwd.loan_contract (contract_id varchar, channel_code varchar)'

test('a DDL without comments still makes a pending table draft', () => {
  const card = draftTableCard(scope, evidence, identity, ddl, date)
  assert.equal(parseDdl(ddl).length, 2)
  assert.equal(card.header.columns[1].meaning, null)
  assert.equal(card.header.columns[1].state, 'pending')
  assert.equal(parseRecord(formatRecord(card)).header.id, card.header.id)
})

test('confirmed wording survives a later catalog sync, and both conflict claims remain', () => {
  const card = draftTableCard(scope, evidence, identity, ddl, date)
  card.header.columns[1] = { ...card.header.columns[1], meaning: '放款时渠道', state: 'confirmed' }
  const synced = applyCatalog(card.header.columns, [
    { name: 'channel_code', type: 'text' },
    { name: 'dpd', type: 'integer' },
  ])
  assert.equal(synced.find(column => column.name === 'channel_code').meaning, '放款时渠道')
  assert.equal(synced.find(column => column.name === 'channel_code').type, 'varchar')
  assert.equal(synced.find(column => column.name === 'dpd').state, 'pending')
  const conflict = addConflict(card.header,
    { claim: 'DPD 从到期日次日开始。', state: 'observed', evidence: [evidence], asOf: date, scope },
    { claim: 'DPD 含宽限日。', state: 'observed', evidence: ['evidence-0043'], asOf: date, scope },
  )
  assert.equal(conflict.facts.filter(fact => fact.claim.includes('DPD')).length, 2)
  const sampled = noteSample(conflict, evidence, date)
  assert.match(sampled.facts.at(-1).claim, /限定样本/)
  assert.match(sampled.facts.at(-1).claim, /不说明全表/)
  assert.equal(sampled.facts.at(-1).state, 'observed')
})

test('a new metric version leaves the old report pointed at the old definition', () => {
  const previous = {
    header: {
      version: 1, kind: 'metric', id: 'metric-27ac', title: '观察日合同逾期率', scope, date,
      revision: 1, tables: ['table-6d218ad3d58ecf947ad9f6cb9bb25be0'],
      numerator: 'DPD 大于等于 30 的合同数', denominator: '纳入范围的合同数',
    },
    body: '## 我的补充\n\n',
  }
  const task = { metrics: [previous.header.id] }
  const { previous: kept, next } = nextMetric(previous, '2026-12-02')
  assert.equal(kept.header.id, 'metric-27ac')
  assert.equal(kept.header.numerator, 'DPD 大于等于 30 的合同数')
  assert.equal(next.header.supersedes, 'metric-27ac')
  assert.equal(next.header.numerator, null)
  assert.equal(next.header.denominator, null)
  assert.notEqual(next.header.id, previous.header.id)
  assert.deepEqual(task.metrics, ['metric-27ac'])
  assert.equal(parseRecord(formatRecord(next)).header.revision, 2)
})
