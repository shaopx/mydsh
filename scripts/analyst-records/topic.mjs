// Incremental topic notes. Organizing records does not create a task of its own.
import { createHash } from 'node:crypto'

const start = '<!-- mydsh:generated -->'
const endMarker = '<!-- /mydsh:generated -->'
const human = '## 我的补充\n\n'

function digest(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function generated(body) {
  const from = body?.indexOf(start) ?? -1
  const to = body?.indexOf(endMarker) ?? -1
  if (from < 0 || to < from) return ''
  return body.slice(from + start.length, to).trim()
}

function humanText(body) {
  return String(body ?? '')
    .replace(/<!-- mydsh:generated -->[\s\S]*?<!-- \/mydsh:generated -->/g, '')
    .replace(/## 我的补充/g, '')
    .trim()
}

export function rollup({ tasks, topic, batchSize = 5, now, manual = false, liveIds }) {
  const live = liveIds ?? new Set(tasks.map(task => task.header.id))
  const missing = (topic?.header.tasks ?? []).filter(id => !live.has(id))
  const completed = tasks.filter(task => task.header.status === 'completed' && live.has(task.header.id))
  const covered = new Set(topic?.header.covered ?? [])
  const fresh = completed.filter(task => !covered.has(task.header.id))
  const edited = humanText(topic?.body).length > 0
  const review = missing.length > 0 || edited
  if (fresh.length === 0) return { status: 'unchanged', count: 0, records: topic && review ? [markReview(topic)] : [] }
  if (!manual && fresh.length < batchSize) {
    return { status: 'waiting', count: fresh.length, records: topic && review ? [markReview(topic)] : [] }
  }
  const batch = manual ? fresh : fresh.slice(0, batchSize)
  if (batch.length === 0) return { status: 'unchanged', count: 0, records: topic && review ? [markReview(topic)] : [] }
  const key = digest(batch.map(task => task.header.id).sort().join('\n'))
  if ((topic?.header.batches ?? []).includes(key)) return { status: 'unchanged', count: batch.length, records: [] }
  const previous = generated(topic?.body)
  const oldLine = previous.split('\n').find(line => line.startsWith('旧结论：') || line.startsWith('变化：')) ?? '旧结论：此前没有专题结论。'
  const paragraph = [
    now + ' 整理 ' + batch.length + ' 项已完成任务。',
    oldLine.startsWith('旧结论：') ? oldLine : '旧结论：' + oldLine,
    '变化：' + batch.map(task => task.header.title).join('、'),
    '未决：' + (batch.flatMap(task => (task.header.facts ?? []).filter(fact => fact.state === 'pending').map(fact => fact.claim)).join('、') || '无'),
  ].join('\n')
  const header = {
    version: 1,
    kind: 'topic',
    id: topic?.header.id ?? 'topic-' + digest(batch.map(task => task.header.id).join('\n')),
    title: topic?.header.title ?? '专题整理',
    scope: topic?.header.scope ?? batch[0].header.scope,
    date: now.slice(0, 10),
    tasks: [...new Set([...(topic?.header.tasks ?? []), ...batch.map(task => task.header.id)])],
    covered: [...covered, ...batch.map(task => task.header.id)],
    batches: [...(topic?.header.batches ?? []), key],
    ...(review ? { review: 'needs-review' } : {}),
  }
  return {
    status: 'written',
    count: batch.length,
    records: [{
      header, body: topic?.body ?? human, generated: (previous ? previous + '\n' : '') + paragraph + '\n',
      fields: ['title', 'date', 'tasks', 'covered', 'batches', ...(review ? ['review'] : [])],
    }],
  }
}

function markReview(topic) {
  if (topic.header.review === 'needs-review') return { header: topic.header, body: topic.body, fields: [] }
  return { header: { ...topic.header, review: 'needs-review' }, body: topic.body, fields: ['review'] }
}
