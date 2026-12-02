import assert from 'node:assert/strict'
import test from 'node:test'
import { parseQueryEvidence } from './query.mjs'

const base = { source: 'training-warehouse', environment: 'training', dialect: 'postgres', canRead: true, canWrite: false }
const sql = 'SELECT c.channel_code FROM dwd.loan_contract c'

function receipt(overrides = {}) {
  return { connection: base, statements: [{ sql, ok: true }], ...overrides }
}

test('the same table name in two databases stays two identities', () => {
  const other = parseQueryEvidence(receipt({ connection: { ...base, source: 'risk-warehouse', environment: 'production' } }))
  const local = parseQueryEvidence(receipt())
  assert.notEqual(local.confirmedTables[0], other.confirmedTables[0])
  assert.equal(local.statements[0].relations[0].name, 'loan_contract')
  assert.equal(other.statements[0].relations[0].name, 'loan_contract')
})

test('a qualified column is kept and an ambiguous column is not confirmed', () => {
  const qualified = parseQueryEvidence(receipt())
  assert.deepEqual(qualified.confirmedColumns, [{ tableId: qualified.confirmedTables[0], name: 'channel_code' }])
  const ambiguous = parseQueryEvidence(receipt({
    statements: [{ sql: 'SELECT channel_code FROM dwd.loan_contract a JOIN dwd.repayment_plan_snapshot b ON a.contract_id = b.contract_id', ok: true }],
  }))
  assert.equal(ambiguous.statements[0].columns[0].state, 'unknown')
  assert.deepEqual(ambiguous.confirmedColumns, [])
})

test('a CTE does not replace the physical table, and a view is not expanded', () => {
  const parsed = parseQueryEvidence(receipt({
    statements: [{
      sql: 'WITH loan_contract AS (SELECT contract_id FROM dwd.loan_contract src) SELECT c.contract_id FROM loan_contract c',
      ok: true,
    }],
  }))
  const kinds = Object.fromEntries(parsed.statements[0].relations.map(relation => [relation.name, relation.kind]))
  assert.equal(kinds.loan_contract, 'cte')
  assert.equal(parsed.statements[0].relations.find(relation => relation.name === 'loan_contract' && relation.schema === 'dwd').kind, 'table')
  assert.equal(parsed.confirmedTables.length, 1)
  const view = parseQueryEvidence(receipt({
    catalog: [{ name: 'dwd.v_contract', kind: 'view' }],
    statements: [{ sql: 'SELECT v.contract_id FROM dwd.v_contract v', ok: true }],
  }))
  assert.equal(view.statements[0].relations[0].kind, 'view')
  assert.deepEqual(view.confirmedTables, [])
  assert.equal(JSON.stringify(view).includes('loan_contract'), false)
})

test('failed, partial, dynamic, shell, excel, and mentioned work do not invent a successful read', () => {
  const failed = parseQueryEvidence(receipt({ statements: [{ sql, ok: false }] }))
  assert.equal(failed.statements[0].status, 'failed')
  assert.deepEqual(failed.confirmedTables, [])
  const partial = parseQueryEvidence({
    connection: base,
    statements: [
      { sql, ok: true },
      { sql: 'SELECT p.dpd FROM dwd.repayment_plan_snapshot p', ok: false },
    ],
  })
  assert.equal(partial.confirmedTables.length, 1)
  assert.equal(partial.statements[1].status, 'failed')
  const dynamic = parseQueryEvidence(receipt({ statements: [{ sql: "EXECUTE IMMEDIATE 'select * from ' || secret", ok: true }] }))
  assert.equal(dynamic.statements[0].dynamic, true)
  assert.deepEqual(dynamic.confirmedTables, [])
  const shell = parseQueryEvidence({ connection: base, source: 'shell', statements: [{ sql, ok: true }] })
  assert.equal(shell.statements[0].status, 'sql-only')
  assert.deepEqual(shell.confirmedTables, [])
  const workbook = parseQueryEvidence({ connection: base, source: 'excel', statements: [{ sql, ok: true }] })
  assert.equal(workbook.statements[0].status, 'workbook')
  assert.deepEqual(workbook.confirmedTables, [])
  const mentioned = parseQueryEvidence({ connection: base, mentioned: ['loan_contract'] })
  assert.equal(mentioned.statements[0].status, 'mentioned')
  assert.deepEqual(mentioned.confirmedTables, [])
})

test('credentials, literals, and result rows stay out of the receipt', () => {
  const parsed = parseQueryEvidence({
    connection: { ...base, password: 'SENTINEL-991-SECRET' },
    rows: [{ customer: 'SENTINEL-991-SECRET' }],
    statements: [{ sql: "SELECT c.channel_code FROM dwd.loan_contract c WHERE c.id = 'SENTINEL-991-SECRET'", ok: true }],
  })
  assert.equal(JSON.stringify(parsed).includes('SENTINEL-991-SECRET'), false)
  assert.equal(parsed.confirmedTables.length, 1)
})

test('a bare JOIN keeps both tables and confirms only uniquely bound fields', () => {
  const parse = sql => parseQueryEvidence(receipt({ statements: [{ sql, ok: true }] }))
  const joined = parse('SELECT id FROM loan JOIN channel ON loan.k = channel.k')
  assert.deepEqual(joined.statements[0].relations.map(row => row.name), ['loan', 'channel'])
  assert.deepEqual(joined.confirmedColumns, [])
  const single = parse('SELECT id FROM loan')
  assert.deepEqual(single.confirmedColumns, [{ tableId: single.confirmedTables[0], name: 'id' }])
})
