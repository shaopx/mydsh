// Reader and writer for the documented v1 analyst Markdown format.
import { createHash } from 'node:crypto'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { z } from 'zod'

const text = z.string().min(1)
const scope = z.object({ user: text, workspace: text, environment: text }).passthrough()
const id = prefix => z.string().regex(new RegExp('^' + prefix + '-[a-z0-9]{4,64}$'))
const states = z.enum(['observed', 'confirmed', 'inferred', 'pending', 'unknown'])
const identifier = z.object({ name: text, quoted: z.boolean() }).passthrough()
const identity = z.object({
  source: text, environment: text, dialect: text,
  namespace: z.array(identifier), table: identifier,
}).passthrough()
const fact = z.object({
  claim: text, state: states, evidence: z.array(id('evidence')),
  asOf: z.iso.date(), scope,
}).passthrough().refine(f => !['observed', 'confirmed'].includes(f.state) || f.evidence.length > 0,
  'observed and confirmed facts require evidence')
const base = z.object({
  version: z.literal(1), title: text, scope, date: z.iso.date(),
  facts: z.array(fact).optional(), tags: z.array(text).optional(),
}).passthrough()
const kinds = {
  task: { status: z.enum(['active', 'completed', 'failed', 'cancelled', 'pending']),
    tables: z.array(z.object({ id: id('table'), role: text, columns: z.array(text) }).passthrough()).optional(),
    metrics: z.array(id('metric')).optional() },
  table: { identity, columns: z.array(z.object({ name: text, type: text.nullable(), meaning: text.nullable(), state: states }).passthrough()).optional() },
  metric: { revision: z.number().int().positive(), supersedes: id('metric').optional(),
    tables: z.array(id('table')), numerator: text.nullable(), denominator: text.nullable() },
  topic: { tasks: z.array(id('task')) },
  preference: { evidence: z.array(id('evidence')).min(1) },
  evidence: { session: text, turn: z.number().int().positive(), seq: z.number().int().nonnegative(), callId: text.optional() },
}
const dirs = { task: '任务', table: '数据资产/表', metric: '数据资产/指标', topic: '专题', preference: '我的约定', evidence: '证据' }
const records = Object.fromEntries(Object.entries(kinds).map(([kind, fields]) =>
  [kind, base.extend({ kind: z.literal(kind), id: id(kind), ...fields })]))

// Identity uses the exact catalog spelling and quoting flags supplied by the adapter.
export function tableId(input) {
  const { source, environment, dialect, namespace, table } = identity.parse(input)
  const part = value => [value.name, value.quoted]
  const key = JSON.stringify([source, environment, dialect, namespace.map(part), part(table)])
  return 'table-' + createHash('sha256').update(key).digest('hex').slice(0, 32)
}

function validate(header) {
  if (!Object.hasOwn(records, header?.kind)) throw new Error('unknown record kind')
  const h = records[header.kind].parse(header)
  if (h.kind === 'table' && (tableId(h.identity) !== h.id || h.scope.environment !== h.identity.environment))
    throw new Error('table identity mismatch')
  return h
}

export function parseRecord(raw) {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(raw)
  if (!match || match.index !== 0) throw new Error('missing YAML frontmatter')
  const header = load(match[1], { schema: JSON_SCHEMA })
  if (!Number.isSafeInteger(header?.version) || header.version < 1) throw new Error('invalid record version')
  if (header.version !== 1) return { readOnly: true, version: header.version, raw }
  // Shared YAML nodes cannot round-trip through a plain JSON snapshot.
  const seen = new Set()
  const pending = [header]
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object') continue
    if (seen.has(value)) throw new Error('shared or circular YAML node')
    seen.add(value)
    for (const child of Object.values(value)) pending.push(child)
  }
  return { readOnly: false, header: validate(header), body: raw.slice(match[0].length) }
}

export function formatRecord(record) {
  if (record.readOnly) throw new Error('unsupported record version is read-only')
  return '---\n' + dump(validate(record.header), { schema: JSON_SCHEMA, noRefs: true, lineWidth: -1 }) + '---\n' + z.string().parse(record.body)
}

export function recordPath(header) {
  const h = validate(header)
  const name = Array.from(h.title.normalize('NFC').replace(/[<>:"/\\|?*\p{C}]/gu, '_').replace(/\./g, '_')).slice(0, 48).join('')
  const yearMonth = h.kind === 'task' ? '/' + h.date.slice(0, 7).replace('-', '/') : ''
  return dirs[h.kind] + yearMonth + '/' + h.id + '_' + name + '.md'
}
