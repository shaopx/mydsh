// Fixture adapter for query receipts. It records names that were accessed, not rows or secrets.
import { tableId } from './protocol.mjs'

const aliasWords = new Set(['where', 'on', 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'group', 'order', 'limit', 'select', 'union', 'having'])

function strip(sql) {
  return String(sql ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^'\\]|\\.)*'/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"/g, match => match)
}

function ident(token) {
  const quoted = token.startsWith('"') && token.endsWith('"')
  return { name: quoted ? token.slice(1, -1) : token, quoted }
}

function parseRelations(sql) {
  const clean = strip(sql)
  if (/\bexecute\s+immediate\b/i.test(clean) || /\|\|/.test(clean)) return { dynamic: true, relations: [] }
  const ctes = new Set([...clean.matchAll(/\b([A-Za-z_][\w]*)\s+as\s*\(/gi)].map(match => match[1].toLowerCase()))
  const relations = []
  const re = /\b(?:from|join)\s+(?!\()("[^"]+"|[A-Za-z_][\w]*)(?:\s*\.\s*("[^"]+"|[A-Za-z_][\w]*))?(?:\s+(?:as\s+)?([A-Za-z_][\w]*))?/gi
  let match
  while ((match = re.exec(clean)) !== null) {
    const schema = match[2] ? ident(match[1]) : null
    const table = ident(match[2] ?? match[1])
    let alias = match[3] ?? null
    if (alias && aliasWords.has(alias.toLowerCase())) {
      re.lastIndex -= alias.length
      alias = null
    }
    const cte = !schema && ctes.has(table.name.toLowerCase())
    relations.push({ schema, table, alias, kind: cte ? 'cte' : 'table' })
  }
  return { dynamic: false, relations }
}

function parseColumns(sql, relations) {
  const clean = strip(sql)
  if ((clean.match(/\bselect\b/gi) ?? []).length !== 1 || /\bfrom\b[^;]*,/i.test(clean)) return []
  const selected = /\bselect\b([\s\S]*?)\bfrom\b/i.exec(clean)
  if (!selected) return []
  return selected[1].split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const match = /^(?:([A-Za-z_][\w]*)\s*\.\s*)?([A-Za-z_][\w]*)$/.exec(part)
    if (!match) return { name: null, qualifier: null, state: 'unknown', confirmed: false }
    const qualifier = match[1] ?? null
    const name = match[2]
    if (!qualifier) {
      const known = relations.filter(relation => relation.kind === 'table').length === 1 && relations.length === 1
      return { name, qualifier: null, state: known ? 'parsed' : 'unknown', confirmed: known, relation: known ? relations[0] : null }
    }
    const relation = relations.find(item => (item.alias ?? item.table.name).toLowerCase() === qualifier.toLowerCase())
    if (!relation || relation.kind !== 'table') return { name, qualifier, state: 'unknown', confirmed: false }
    return { name, qualifier, state: 'parsed', confirmed: true, relation }
  })
}

function operationOf(sql) {
  const word = /^\s*([a-z]+)/i.exec(strip(sql))?.[1]?.toLowerCase()
  if (word === 'select' || word === 'with') return 'read'
  if (['insert', 'update', 'delete', 'merge'].includes(word)) return 'write'
  return 'unknown'
}

function applyCatalog(relation, catalog) {
  if (relation.kind === 'cte') return relation
  const qualified = relation.schema ? relation.schema.name + '.' + relation.table.name : relation.table.name
  const found = (catalog ?? []).find(item => item.name === qualified || item.name === relation.table.name)
  return found?.kind === 'view' ? { ...relation, kind: 'view' } : relation
}

function identityFor(connection, relation) {
  return {
    source: connection.source,
    environment: connection.environment,
    dialect: connection.dialect,
    namespace: relation.schema ? [relation.schema] : [],
    table: relation.table,
  }
}

function statementResult(connection, statement, catalog) {
  const parsed = parseRelations(statement.sql)
  const relations = parsed.relations.map(relation => applyCatalog(relation, catalog))
  const columns = parsed.dynamic ? [] : parseColumns(statement.sql, relations)
  const operation = operationOf(statement.sql)
  const permitted = operation === 'write' ? connection.canWrite === true : connection.canRead === true
  const executed = statement.ok === true && permitted && !parsed.dynamic
  return {
    status: executed ? 'executed' : 'failed',
    operation,
    permitted,
    dynamic: parsed.dynamic,
    relations: parsed.dynamic
      ? [{ kind: 'unknown', confirmed: false }]
      : relations.map(relation => ({
        schema: relation.schema?.name ?? null,
        name: relation.table.name,
        quoted: relation.table.quoted,
        alias: relation.alias,
        kind: relation.kind,
        id: relation.kind === 'table' ? tableId(identityFor(connection, relation)) : null,
        confirmed: executed && relation.kind === 'table',
      })),
    columns: columns.map(column => ({
      name: column.name,
      qualifier: column.qualifier,
      state: column.state,
      confirmed: executed && column.confirmed === true,
      tableId: column.relation?.kind === 'table' ? tableId(identityFor(connection, column.relation)) : null,
    })),
  }
}

export function parseQueryEvidence(receipt) {
  const connection = {
    source: receipt.connection.source,
    environment: receipt.connection.environment,
    dialect: receipt.connection.dialect,
    canRead: receipt.connection.canRead === true,
    canWrite: receipt.connection.canWrite === true,
  }
  const source = receipt.source ?? 'fixture'
  if (source === 'excel') {
    return { environment: connection.environment, dialect: connection.dialect, operation: 'unknown', source, statements: [{ status: 'workbook', operation: 'unknown', relations: [], columns: [] }], confirmedTables: [], confirmedColumns: [] }
  }
  if (source === 'shell') {
    return {
      environment: connection.environment, dialect: connection.dialect, operation: 'unknown', source,
      statements: (receipt.statements ?? []).map(() => ({ status: 'sql-only', operation: 'unknown', relations: [], columns: [] })),
      confirmedTables: [], confirmedColumns: [],
    }
  }
  const mentioned = (receipt.mentioned ?? []).map(name => ({ status: 'mentioned', operation: 'unknown', relations: [{ name, kind: 'unknown', confirmed: false }], columns: [] }))
  const statements = (receipt.statements ?? []).map(statement => statementResult(connection, statement, receipt.catalog))
  const confirmedTables = [...new Set(statements.flatMap(statement => statement.relations.filter(relation => relation.confirmed).map(relation => relation.id)))]
  const confirmedColumns = statements.flatMap(statement => statement.columns.filter(column => column.confirmed).map(column => ({ tableId: column.tableId, name: column.name })))
  const operations = new Set(statements.map(statement => statement.operation).filter(item => item === 'read' || item === 'write'))
  return {
    environment: connection.environment,
    dialect: connection.dialect,
    source,
    operation: operations.size === 0 ? 'unknown' : operations.size === 1 ? [...operations][0] : 'mixed',
    statements: [...mentioned, ...statements],
    confirmedTables,
    confirmedColumns,
  }
}
