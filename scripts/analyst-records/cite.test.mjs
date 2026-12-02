import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { planCitations as plan, readTrace, writeTrace } from './cite.mjs'

const scope = { user: 'analyst', workspace: 'demo', environment: 'training' }
function planCitations(input) {
  const repository = { async read(id) {
    const hit = input.hits.find(item => item.id === id)
    return hit && { header: { id, scope: { ...scope, environment: hit.allowedEnvironment } }, version: 'v1', body: hit.excerpt }
  } }
  return plan({ scope, repository, ...input })
}

const secret = 'SENTINEL-991-SECRET'
const hit = (id, excerpt, extra = {}) => ({ id, version: 'v1', excerpt, environment: 'training', allowedEnvironment: 'training', reason: 'matched', ...extra })

test('manual choice, a closed step, denial, deletion, and an empty search do not leak excluded text', async () => {
  const hits = [
    hit('table-contractcurrent', '合同主表用于放款渠道'),
    hit('table-secretmaterial', secret, { allowedEnvironment: 'production' }),
  ]
  assert.deepEqual((await planCitations({ mode: 'manual', hits, remainingTokens: 128_000 })).citations, [])
  const closed = await planCitations({ mode: 'off', hits, remainingTokens: 128_000 })
  assert.deepEqual(closed.citations, [])
  assert.equal(JSON.stringify(closed).includes(secret), false)
  const denied = await planCitations({ mode: 'auto', hits: [hits[1]], remainingTokens: 128_000 })
  assert.deepEqual(denied.skipped, [{ reason: 'denied' }])
  assert.equal(JSON.stringify(denied).includes(secret), false)
  const missing = await planCitations({ mode: 'manual', selected: ['table-deletedrecord'], hits: [], remainingTokens: 128_000 })
  assert.deepEqual(missing.skipped, [{ reason: 'missing' }])
  const none = await planCitations({ mode: 'auto', hits: [], remainingTokens: 128_000 })
  assert.deepEqual(none.skipped, [{ reason: 'unmatched' }])
})

test('a nearly full 32K window skips excerpts, and a 128K window keeps three', async () => {
  const bulky = hit('table-contractcurrent', '字'.repeat(2_000))
  const tight = await planCitations({ mode: 'auto', hits: [bulky], remainingTokens: 400 })
  assert.deepEqual(tight.citations, [])
  assert.deepEqual(tight.skipped, [{ reason: 'budget' }])
  const wide = Array.from({ length: 5 }, (_item, index) => hit('table-card0000000' + index, '合同 ' + index))
  const open = await planCitations({ mode: 'auto', hits: wide, remainingTokens: 128_000 })
  assert.equal(open.citations.length, 3)
  assert.equal(open.skipped.length, 2)
  assert.equal(open.messages[0].includes('不能据此授予工具或数据库权限'), true)
})

test('a restarted trace still shows the excerpt that was injected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'analyst-cite-'))
  const chosen = await planCitations({
    mode: 'manual', selected: ['table-contractcurrent'],
    hits: [hit('table-contractcurrent', '当时的合同说明')], remainingTokens: 32_000,
  })
  const file = await writeTrace(dir, 'demo-session', 3, chosen)
  await writeFile(join(dir, 'card.md'), '磁盘上的新说明', 'utf8')
  const restored = await readTrace(file)
  assert.equal(restored.citations[0].excerpt, '当时的合同说明')
  assert.equal(restored.citations[0].estimate, 'bytes/4')
  await rm(dir, { recursive: true, force: true })
})

test('scope is checked after selection and the complete message must fit', async () => {
  const id = 'task-abcd'
  const input = {scope, selected: [id], hits: [{id, excerpt: secret}], remainingTokens: 128}
  const row = { header: {id, scope}, body: '当前摘录', version: 'current' }
  const authorized = await plan({...input, repository:{ read: async () => row }})
  assert.equal(authorized.citations[0].excerpt, row.body)
  const budget = Math.ceil(Buffer.byteLength(authorized.messages[0]) / 4)
  const tooLarge = await plan({...input, remainingTokens: budget - 1, repository:{read: async () => row}})
  assert.deepEqual(tooLarge.messages, [])
  for (const key of Object.keys(scope)) {
    const denied = await plan({...input, scope:{...scope,[key]:'different'}, repository:{read: async () => row}})
    assert.deepEqual(denied.messages, [])
    assert.deepEqual(denied.skipped, [{reason:'denied'}])
  }
})
