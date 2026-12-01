import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { formatRecord, parseRecord, recordPath, tableId } from './protocol.mjs'

const dir = new URL('../../mydocs/architecture/analyst-records/examples/', import.meta.url)
const expected = JSON.parse(readFileSync(new URL('parsed.json', dir)))
for (const [id, snapshot] of Object.entries(expected)) {
  test(id + ' matches its readable fixture', () => {
    const raw = readFileSync(new URL(id + '.md', dir), 'utf8')
    assert.deepEqual(parseRecord(raw), snapshot)
    assert.deepEqual(parseRecord(formatRecord(snapshot)), snapshot)
  })
}
const task = expected['task-7bd2']
const raw = formatRecord(task)
test('human body, extensions and missing optional fields survive', () => {
  const h = { ...task.header, extra: { '手工校验': true } }
  delete h.tags
  const body = task.body + '\r\n## 人工新增\r\n段落 / 表\r\n'
  assert.deepEqual(parseRecord(formatRecord({ header: h, body })), { readOnly: false, header: h, body })
})
test('future versions are readable and cannot be serialized', () => {
  const future = raw.replace('version: 1', 'version: 2')
  const parsed = parseRecord(future)
  assert.equal(parsed.raw, future)
  assert.throws(() => formatRecord(parsed), /read-only/)
})
test('invalid headers fail without fallback', () => {
  for (const invalid of [raw.replace('version: 1', 'version: ['), raw.replace('version: 1', 'version: 1\nversion: 1'), 'prose\n' + raw, raw.replace('task-7bd2', '../../secret'),raw.replace('status: pending','status: success')])
    assert.throws(() => parseRecord(invalid))
})
test('names remain inside their kind directory on Windows and POSIX', () => {
  for (const title of ['../CON:<a>|?*', 'D:\\outside/file', 'NUL', '季度核查']) {
    const path = recordPath({ ...task.header, title })
    assert.match(path, /^任务\/2026\/12\/task-7bd2_[^<>:"/\\|?*.]+\.md$/u)
  }
})
test('catalog identity separates stores, environments, spelling and quotation', () => {
  const {identity} = Object.values(expected).find(r => r.header.kind === 'table').header
  const variants = [identity,{...identity,source:'second'},{...identity,environment:'test'},{...identity,namespace:[]},
    {...identity,table:{...identity.table,quoted:true}},{...identity,table:{...identity.table,name:'Loan_Contract'}}]
  assert.equal(new Set(variants.map(tableId)).size, variants.length)
})
