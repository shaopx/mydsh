import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { searchRecords, serializeIndex } from './search.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'production' }
const training = { ...scope, environment: 'training' }

function row(header) {
  return { header, path: '/records/' + header.id + '.md' }
}

const records = [
  row({ version: 1, kind: 'table', id: 'table-contractcurrent', title: '合同主表', scope, date: '2026-12-01', aliases: ['车贷合同'], tags: ['车贷', '渠道'], lifecycle: 'current' }),
  row({ version: 1, kind: 'table', id: 'table-snapshotcurrent', title: '还款计划日快照', scope, date: '2026-12-01', aliases: ['期次快照'], tags: ['逾期', '期次'], lifecycle: 'current' }),
  row({ version: 1, kind: 'table', id: 'table-contracthistory', title: '合同历史状态', scope, date: '2026-12-01', aliases: ['历史合同'], tags: ['车贷'], lifecycle: 'history' }),
  row({ version: 1, kind: 'metric', id: 'metric-overduecurrent', title: '观察日合同逾期率', scope, date: '2026-12-01', tags: ['车贷', '渠道', '逾期'], lifecycle: 'current', facts: [{ state: 'confirmed' }] }),
  row({ version: 1, kind: 'table', id: 'table-contracttestenv', title: '合同主表', scope: training, date: '2026-12-01', aliases: ['车贷合同'], tags: ['车贷', '渠道', '逾期'], lifecycle: 'current' }),
]

test('a business question finds the contract, the snapshot, and the metric without the test copy', () => {
  const hits = searchRecords(records, '上季度各渠道车贷逾期', scope)
  const ids = hits.map(hit => hit.id)
  assert.ok(ids.includes('table-contractcurrent'))
  assert.ok(ids.includes('table-snapshotcurrent'))
  assert.ok(ids.includes('metric-overduecurrent'))
  assert.equal(ids.includes('table-contracttestenv'), false)
  const current = hits.find(hit => hit.id === 'table-contractcurrent')
  const history = hits.find(hit => hit.id === 'table-contracthistory')
  assert.equal(current.lifecycle, 'current')
  assert.equal(history.lifecycle, 'history')
  assert.notEqual(current.id, history.id)
  assert.deepEqual(searchRecords(records, '恒星轨道', scope), [])
})

test('deleting the index and moving a file still rebuilds from the record id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'analyst-search-'))
  const file = join(dir, 'index.json')
  const first = searchRecords(records, '上季度各渠道车贷逾期', scope)
  await writeFileAtomic(file, serializeIndex(first), { mode: 0o600 })
  await rm(file)
  const moved = records.map(record => ({ ...record, path: '/moved/' + record.header.id + '.md' }))
  const second = searchRecords(moved, '上季度各渠道车贷逾期', scope)
  assert.deepEqual(second.map(hit => hit.id), first.map(hit => hit.id))
  await assert.rejects(readFile(file, 'utf8'))
  await rm(dir, { recursive: true, force: true })
})
