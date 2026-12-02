// Table and metric cards. Machine drafts stay pending; a person's confirmed wording is left in place.
import { createHash } from 'node:crypto'
import { tableId } from './protocol.mjs'

const human = '## 我的补充\n\n'

export function parseDdl(sql) {
  const body = /\(([\s\S]*)\)/.exec(String(sql))?.[1] ?? ''
  return body.split(',').map(part => part.replace(/--.*$/, '').trim()).filter(Boolean).flatMap(part => {
    const [name, type] = part.split(/\s+/)
    if (!name || /^(constraint|primary|unique|foreign)$/i.test(name)) return []
    return [{ name, type: type ?? 'unknown' }]
  })
}

export function draftTableCard(scope, evidenceId, identity, ddl, date) {
  const columns = parseDdl(ddl).map(column => ({ name: column.name, type: column.type, meaning: null, state: 'pending' }))
  return {
    header: {
      version: 1, kind: 'table', id: tableId(identity), title: identity.table.name, scope, date, identity, columns,
      facts: [{ claim: '结构来自 DDL，字段含义尚未确认。', state: 'observed', evidence: [evidenceId], asOf: date, scope }],
    },
    body: human,
    generated: '待核实。DDL 没有提供业务注释。\n',
    fields: ['title', 'date', 'columns', 'facts'],
  }
}

export function applyCatalog(columns, incoming) {
  const next = columns.map(column => {
    const found = incoming.find(item => item.name === column.name)
    if (!found || column.state === 'confirmed') return { ...column }
    return { ...column, type: found.type }
  })
  for (const column of incoming) {
    if (!next.some(item => item.name === column.name))
      next.push({ name: column.name, type: column.type, meaning: null, state: 'pending' })
  }
  return next
}

export function addConflict(header, left, right) {
  return { ...header, facts: [...(header.facts ?? []), left, right] }
}

export function noteSample(header, evidenceId, date) {
  const fact = {
    claim: '在限定样本中，重组后同一合同对应多条期次。这不说明全表都是一对多。',
    state: 'observed', evidence: [evidenceId], asOf: date, scope: header.scope,
  }
  return { ...header, facts: [...(header.facts ?? []), fact] }
}

export function nextMetric(previous, date) {
  const revision = previous.header.revision + 1
  const id = 'metric-' + createHash('sha256').update(previous.header.id + ':' + revision).digest('hex').slice(0, 16)
  const next = {
    header: {
      version: 1, kind: 'metric', id, title: previous.header.title, scope: previous.header.scope, date,
      revision, supersedes: previous.header.id, tables: [...previous.header.tables],
      numerator: null, denominator: null,
      facts: [{ claim: '新口径的分子、分母和生效期间待核实。', state: 'pending', evidence: [], asOf: date, scope: previous.header.scope }],
    },
    body: human,
    generated: '待核实。没有把上一版口径当成这一版的事实。\n',
    fields: ['title', 'date', 'revision', 'supersedes', 'tables', 'numerator', 'denominator', 'facts'],
  }
  return { previous, next }
}
