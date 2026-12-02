import assert from 'node:assert/strict'
import test from 'node:test'
import { rollup } from './topic.mjs'

const scope = { user: 'demo', workspace: 'loan-risk', environment: 'training' }

function task(id, title, status = 'completed') {
  return { header: { id, title, status, scope, facts: [{ claim: title, state: 'pending', evidence: [], asOf: '2026-12-01', scope }] } }
}

test('five completed tasks are summarized once, and a failed fifth task does not count', () => {
  const done = Array.from({ length: 5 }, (_item, index) => task('task-done0000000' + index, index === 0 ? '32K 时发生溢出' : '已完成事项 ' + index))
  const first = rollup({ tasks: done, topic: null, now: '2026-12-02T00:00:00.000Z' })
  assert.equal(first.status, 'written')
  assert.equal(first.records[0].header.kind, 'topic')
  assert.match(first.records[0].generated, /32K 时发生溢出/)
  const again = rollup({ tasks: done, topic: { header: first.records[0].header, body: first.records[0].body }, now: '2026-12-03T00:00:00.000Z' })
  assert.equal(again.status, 'unchanged')
  assert.deepEqual(again.records, [])
  const failed = rollup({
    tasks: [...done.slice(0, 4), task('task-failed000001', '失败的核对', 'failed')],
    topic: null, now: '2026-12-02T00:00:00.000Z',
  })
  assert.equal(failed.status, 'waiting')
  assert.equal(failed.count, 4)
})

test('an upgrade keeps the old fault, and a hand edit or a deleted source asks for review', () => {
  const oldTask = task('task-oldwindow001', '32K 时发生溢出')
  const first = rollup({ tasks: [oldTask], topic: null, now: '2026-11-01T00:00:00.000Z', manual: true })
  const stored = {
    header: first.records[0].header,
    body: '## 我的补充\n<!-- mydsh:generated -->\n' + first.records[0].generated + '<!-- /mydsh:generated -->\n',
  }
  const upgraded = task('task-newwindow001', '升级到 128K')
  const second = rollup({ tasks: [oldTask, upgraded], topic: stored, now: '2026-12-02T00:00:00.000Z', manual: true })
  assert.match(second.records[0].generated, /32K 时发生溢出/)
  assert.match(second.records[0].generated, /升级到 128K/)
  const edited = { header: second.records[0].header, body: stored.body + '分析师补充了这句话。\n' }
  const reviewed = rollup({ tasks: [oldTask, upgraded], topic: edited, now: '2026-12-03T00:00:00.000Z' })
  assert.equal(reviewed.records[0].header.review, 'needs-review')
  assert.match(reviewed.records[0].body, /分析师补充了这句话/)
  const missing = rollup({
    tasks: [upgraded], topic: edited, liveIds: new Set([upgraded.header.id]), now: '2026-12-04T00:00:00.000Z',
  })
  assert.equal(missing.records[0].header.review, 'needs-review')
  assert.match(missing.records[0].body, /32K 时发生溢出/)
})
