// Deterministic task notes. A model summary may be attached only after its citations check out.
import { createHash } from 'node:crypto'
import { eventKey, recordId } from './archive.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
const start = '<!-- mydsh:generated -->'
const end = '<!-- /mydsh:generated -->'
const secret = /(?:(?<![\w-])1[3-9]\d{9}\b|(?<![\w-])\d{12,19}\b|\b(?:password|pwd|token|secret)\b\s*[:=]\s*\S+|\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-SECRET\b|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gi
const suspicion = /怀疑|也许|可能|猜测/
const unsupportedSuccess = /已证实|执行成功|查询成功|已经完成|已完成/

export function redact(text) {
  const value = String(text ?? '')
  const redacted = value.replace(secret, '[已省略]')
  return { text: redacted, changed: redacted !== value }
}

function clip(text, max) {
  return Array.from(redact(text).text.replace(/\s+/g, ' ').trim()).slice(0, max).join('')
}

export function continuingTaskId(scope, sessionId) {
  return 'task-' + digest(JSON.stringify([scope.user, scope.workspace, scope.environment, sessionId, 'task'])).slice(0, 16)
}

function freshTaskId(scope, event) {
  return 'task-' + digest(eventKey(scope, event) + '\nfresh').slice(0, 16)
}

function generatedLines(body) {
  const from = body?.indexOf(start) ?? -1
  const to = body?.indexOf(end) ?? -1
  if (from < 0 || to < from) return []
  return body.slice(from + start.length, to).split('\n').map(line => line.trim()).filter(Boolean)
}

function sameFact(fact) {
  return JSON.stringify([fact.claim, fact.state, fact.evidence])
}

export function draftTurn(scope, event, transcript, previous = null) {
  const source = transcript ?? {}
  const question = clip(source.question ?? '', 80)
  const assistant = clip(source.assistant ?? '', 80)
  const actions = Array.isArray(source.actions) ? source.actions : []
  const succeeded = actions.filter(action => action.ok === true)
  const failed = actions.filter(action => action.ok === false)
  const evidence = recordId('evidence', scope, event)
  const fresh = source.fresh === true
  const task = fresh ? freshTaskId(scope, event) : (previous?.header.id ?? continuingTaskId(scope, event.sessionId))
  const date = event.time.slice(0, 10)
  const suspects = suspicion.test(source.question ?? '') || suspicion.test(source.assistant ?? '')
  let status = 'pending'
  let claim = question ? '用户提问：' + question : '本轮没有留下可引用的问题。'
  if (event.reasonKind === 'aborted') {
    status = 'cancelled'
    claim = '用户取消了这一轮。'
  } else if (event.reasonKind === 'error' || (failed.length > 0 && succeeded.length === 0)) {
    status = 'failed'
    claim = '查询或操作没有成功。'
  } else if (source.verified === false) {
    status = 'pending'
    claim = '已修改，待现场验证。'
  } else if (unsupportedSuccess.test(source.assistant ?? '') && succeeded.length === 0) {
    status = 'pending'
    claim = '助手声称已经完成，但没有成功的工具证据。'
  } else if (source.delivery === true && !suspects && failed.length === 0) {
    status = 'completed'
    claim = '用户确认这次交付。'
  } else if (suspects) {
    status = 'pending'
    claim = '用户怀疑：' + question
  }
  if (suspects && /已证实/.test(claim)) claim = '用户怀疑：' + question
  const fact = { claim, state: 'pending', evidence: [evidence], asOf: date, scope }
  const priorFacts = fresh ? [] : (previous?.header.facts ?? [])
  const facts = priorFacts.some(item => item.evidence?.includes(evidence))
    ? priorFacts
    : [...priorFacts, fact]
  const line = evidence + ' ' + claim
  const lines = fresh ? [] : generatedLines(previous?.body)
  const generated = (lines.some(item => item.startsWith(evidence + ' ')) ? lines : [...lines, line]).join('\n') + '\n'
  const header = {
    version: 1,
    kind: 'task',
    id: task,
    title: previous?.header.title ?? (question || '轮次 ' + event.turn),
    scope,
    date,
    status,
    session: event.sessionId,
    facts,
  }
  const evidenceHeader = {
    version: 1, kind: 'evidence', id: evidence, title: '轮次记录', scope, date,
    session: event.sessionId, turn: event.turn, seq: event.endSeq,
  }
  const fields = previous ? ['date', 'status', 'facts', 'session'] : ['title', 'date', 'status', 'facts', 'session']
  return {
    evidenceIds: [evidence],
    allowsSuccess: succeeded.length > 0 && !suspects && source.verified !== false,
    records: [
      {
        header: evidenceHeader,
        body: '## 我的补充\n\n',
        generated: '动作 ' + actions.length + ' 项，成功 ' + succeeded.length + ' 项。工具原文未收录。\n',
        fields: ['title', 'date', 'session', 'turn', 'seq'],
      },
      {
        header,
        body: previous?.body ?? '## 我的补充\n\n',
        generated,
        fields,
      },
    ],
  }
}

// A summary can add wording. It cannot invent a citation or upgrade a suspicion into a confirmed result.
export function reviewedSummary(summary, draft) {
  const text = redact(summary).text
  const ids = text.match(/evidence-[a-z0-9]{4,64}/g) ?? []
  const allowed = new Set(draft.evidenceIds)
  if (ids.length === 0 || ids.some(id => !allowed.has(id))) throw new Error('summary cites an unknown evidence id')
  if (!draft.allowsSuccess && unsupportedSuccess.test(text)) throw new Error('summary claims success without evidence')
  return text
}

export function withSummary(draft, summary) {
  const text = reviewedSummary(summary, draft)
  const records = draft.records.map(record => record.header.kind === 'task'
    ? { ...record, generated: record.generated + text + '\n' }
    : record)
  return { ...draft, records }
}

export function planMerge(scope, primary, secondary, date) {
  const seen = new Set((primary.header.facts ?? []).map(sameFact))
  const facts = [...(primary.header.facts ?? [])]
  for (const fact of secondary.header.facts ?? []) if (!seen.has(sameFact(fact))) facts.push(fact)
  const notice = {
    claim: '已并入 ' + primary.header.id,
    state: 'pending', evidence: [], asOf: date, scope,
  }
  return [
    { header: { ...primary.header, date, facts }, body: primary.body, fields: ['date', 'facts'] },
    {
      header: {
        ...secondary.header, date, status: 'cancelled',
        facts: [...(secondary.header.facts ?? []), notice],
      },
      body: secondary.body,
      fields: ['date', 'status', 'facts'],
    },
  ]
}

export function planSplit(scope, task, evidenceIds, title, date) {
  const moving = new Set(evidenceIds)
  const stay = []
  const moved = []
  for (const fact of task.header.facts ?? []) {
    const ids = fact.evidence ?? []
    if (ids.length > 0 && ids.every(id => moving.has(id))) moved.push(fact)
    else stay.push(fact)
  }
  if (moved.length === 0) throw new Error('split did not match a whole fact')
  const id = 'task-' + digest(JSON.stringify([task.header.id, ...evidenceIds])).slice(0, 16)
  const kept = generatedLines(task.body).filter(line => [...moving].every(item => !line.startsWith(item + ' ')))
  return [
    {
      header: { ...task.header, date, facts: stay },
      body: task.body,
      generated: kept.join('\n') + (kept.length ? '\n' : ''),
      fields: ['date', 'facts'],
    },
    {
      header: {
        version: 1, kind: 'task', id, title, scope, date, status: 'pending', session: task.header.session,
        facts: moved, splitFrom: task.header.id,
      },
      body: '## 我的补充\n\n',
      generated: '从 ' + task.header.id + ' 拆出。\n',
      fields: ['title', 'date', 'status', 'facts', 'session', 'splitFrom'],
    },
  ]
}

export function createDrafter({ scope, transcript, readTask }) {
  return async function archive(event, context = {}) {
    const source = context.capture ?? await transcript(event)
    if (!source) throw Object.assign(new Error('turn source unavailable'), { code: 'SOURCE_UNAVAILABLE' })
    const existingId = source?.fresh === true ? null : (context.activeTask ?? continuingTaskId(scope, event.sessionId))
    const previous = existingId ? await readTask(existingId) : null
    const records = draftTurn(scope, event, source, previous).records
    const task = records.find(record => record.header.kind === 'task')
    if (previous) task.baseVersion = previous.version
    if (!source.fresh && context.activeTask && !previous) task.header.id = context.activeTask
    return records
  }
}
