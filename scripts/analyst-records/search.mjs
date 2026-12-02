// Local record search. The index is disposable; the Markdown files are the source.
export function searchRecords(records, query, scope) {
  const text = String(query ?? '').trim()
  if (!text) return []
  const hits = []
  for (const record of records) {
    const header = record.header
    if (!header || header.scope?.user !== scope.user || header.scope?.workspace !== scope.workspace || header.scope?.environment !== scope.environment)
      continue
    const aliases = header.aliases ?? []
    const tags = header.tags ?? []
    const textual = []
    if (header.title === text || header.id === text) textual.push('exact')
    if (aliases.some(alias => text.includes(alias))) textual.push('alias')
    if (tags.some(tag => text.includes(tag))) textual.push('tag')
    if (!textual.length) continue
    if (header.kind === 'metric' && (header.facts ?? []).some(fact => fact.state === 'confirmed')) textual.push('confirmed')
    if (header.kind === 'task' && header.status === 'completed') textual.push('case')
    let score = 0
    if (textual.includes('exact')) score += 100
    if (textual.includes('alias')) score += 40
    if (textual.includes('confirmed')) score += 30
    if (textual.includes('tag')) score += 20
    if (textual.includes('case')) score += 10
    hits.push({
      id: header.id, kind: header.kind, title: header.title, path: record.path ?? null,
      reasons: textual, score, lifecycle: header.lifecycle ?? null,
    })
  }
  return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

export function serializeIndex(hits) {
  return JSON.stringify(hits.map(hit => ({ id: hit.id, score: hit.score, reasons: hit.reasons, lifecycle: hit.lifecycle }))) + '\n'
}
