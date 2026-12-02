// Durable queue from a finished turn to Markdown records.
// The chat loop only hands over a reference; this module never runs inside it.
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { openRepository } from './repository.mjs'

const fileOptions = { mode: 0o600, dirMode: 0o700 }
const internalPurpose = new Set(['compaction', 'title', 'archive', 'summary'])
const reasonKinds = new Set(['completed', 'max-tokens', 'aborted', 'error'])
const digest = text => createHash('sha256').update(text).digest('hex')

export function eventKey(scope, event) {
  return JSON.stringify([scope.user, scope.workspace, scope.environment, event.sessionId, event.turn, event.endSeq])
}

export function recordId(prefix, scope, event) {
  return prefix + '-' + digest(eventKey(scope, event)).slice(0, 16)
}

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

function initialState(enabledAt) {
  return { version: 1, enabledAt, cursors: {}, pending: [], done: [] }
}

function nextJob(state, tried) {
  return state.pending
    .filter(job => (job.status === 'ready' || job.status === 'waiting') && !tried.has(job.key))
    .filter(job => !state.pending.some(earlier => earlier.event.sessionId === job.event.sessionId && earlier.endSeq < job.endSeq))
    .sort((a, b) => a.endSeq - b.endSeq || a.key.localeCompare(b.key))[0] ?? null
}

// Map one logged turn/end into the reference the queue stores.
export function referenceFromTurn(sessionId, event) {
  if (event?.type !== 'turn/end') return null
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('missing session')
  if (!Number.isInteger(event.seq) || event.seq < 0) throw new Error('invalid seq')
  if (!Number.isFinite(event.time)) throw new Error('invalid event time')
  return {
    type: 'turn/end',
    sessionId,
    turn: event.data?.turn,
    endSeq: event.seq,
    time: new Date(event.time).toISOString(),
    reason: event.data?.reason,
    purpose: event.purpose,
    internal: event.internal === true,
  }
}

export function defaultRecords(scope, event) {
  const date = event.time.slice(0, 10)
  const evidence = recordId('evidence', scope, event)
  const task = recordId('task', scope, event)
  const human = '## 我的补充\n\n'
  return [
    {
      header: {
        version: 1, kind: 'evidence', id: evidence, title: '轮次结束', scope, date,
        session: event.sessionId, turn: event.turn, seq: event.endSeq,
      },
      body: human,
      generated: '记录轮次结束，原因 ' + event.reasonKind + '。原文未收录。\n',
      fields: ['title', 'date', 'session', 'turn', 'seq'],
    },
    {
      header: {
        version: 1, kind: 'task', id: task, title: '轮次 ' + event.turn, scope, date, status: 'pending',
        facts: [{
          claim: '本轮已经结束，笔记待补写。',
          state: 'pending',
          evidence: [evidence],
          asOf: date,
          scope,
        }],
      },
      body: human,
      generated: '待补写。\n',
      fields: ['title', 'date', 'status', 'facts'],
    },
  ]
}

export async function openArchive(directory, scope, options = {}) {
  const enabledAt = options.enabledAt ?? new Date().toISOString()
  const capacity = options.capacity ?? 32
  const maxAttempts = options.maxAttempts ?? 3
  const archive = options.archive ?? ((event, context) => defaultRecords(context.scope, event))
  const crashAfterPuts = options.crashAfterPuts ?? Infinity
  const crashBeforeCursor = options.crashBeforeCursor === true
  const scopeKey = { user: scope.user, workspace: scope.workspace, environment: scope.environment }
  const repository = await openRepository(directory, scopeKey, {
    enabled: true,
    atomic: options.atomic,
    lockOptions: { waitMs: 10_000 },
  })
  const stateDirectory = join(directory, '.state', 'archive')
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  const stateFile = join(stateDirectory, digest(JSON.stringify(scopeKey)) + '.json')
  const controller = new AbortController()
  let closed = false
  let draining = null

  async function load() {
    try {
      return JSON.parse(await readFile(stateFile, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return initialState(enabledAt)
      throw error
    }
  }
  function mutate(change) {
    return withFileLock(stateFile, async () => {
      const state = await load()
      const result = await change(state)
      await writeFileAtomic(stateFile, JSON.stringify(state) + '\n', fileOptions)
      return result
    }, { waitMs: 10_000 })
  }
  function classify(event, historical) {
    if (event?.type !== 'turn/end') return { status: 'ignored', reason: 'not-a-turn' }
    if (event.internal === true || internalPurpose.has(event.purpose)) return { status: 'ignored', reason: 'internal' }
    if (typeof event.sessionId !== 'string' || event.sessionId === '') throw new Error('missing session')
    if (!Number.isInteger(event.turn) || event.turn < 1) throw new Error('invalid turn')
    if (!Number.isInteger(event.endSeq) || event.endSeq < 0) throw new Error('invalid seq')
    if (typeof event.time !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(event.time) || Number.isNaN(Date.parse(event.time)))
      throw new Error('invalid event time')
    if (!reasonKinds.has(event.reason?.kind ?? event.reasonKind)) throw new Error('missing turn reason')
    return { status: historical ? 'historical' : 'check-time' }
  }
  async function enqueue(event, historical, capture) {
    if (closed) throw new Error('archive queue is closed')
    const decision = classify(event, historical)
    if (decision.status === 'ignored') return decision
    const reasonKind = event.reason?.kind ?? event.reasonKind
    const stored = {
      type: 'turn/end',
      sessionId: event.sessionId,
      turn: event.turn,
      endSeq: event.endSeq,
      time: event.time,
      reasonKind,
    }
    const key = eventKey(scopeKey, stored)
    return mutate(state => {
      if (!historical && stored.time < state.enabledAt) return { status: 'ignored', reason: 'before-start' }
      if (state.done.includes(key) || state.pending.some(job => job.key === key)) return { status: 'duplicate' }
      const active = state.pending.filter(job => job.status !== 'needs-retry').length
      state.pending.push({
        key,
        status: active >= capacity ? 'waiting' : 'ready',
        attempts: 0,
        error: null,
        endSeq: stored.endSeq,
        event: stored,
        ...(capture ? { capture } : {}),
      })
      return { status: 'queued', key }
    })
  }
  async function save(record, job) {
    const existing = await repository.read(record.header.id)
    return repository.put(
      { header: record.header, body: record.body },
      Object.hasOwn(record, 'baseVersion') ? record.baseVersion : existing?.version ?? null,
      { generated: record.generated, fields: record.fields ?? [], draftKey: job.key },
    )
  }
  async function run(job, tried) {
    if (controller.signal.aborted) throw fail('ABORT', 'archive queue is closed')
    let puts = 0
    try {
      const records = await archive(job.event, { signal: controller.signal, scope: scopeKey, capture: job.capture, activeTask: (await load()).activeTasks?.[job.event.sessionId] })
      if (controller.signal.aborted) throw fail('ABORT', 'archive queue is closed')
      for (const record of records) {
        const result = await save(record, job)
        if (result.status === 'conflict') {
          await mutate(state => {
            const pending = state.pending.find(item => item.key === job.key)
            pending.status = 'needs-review'
            pending.draft = result.draft
          })
          return
        }
        if (!['saved', 'deleted'].includes(result.status)) throw new Error('unexpected archive write')
        puts += 1
        if (puts >= crashAfterPuts) throw fail('CRASH', 'archive stopped after a record write')
      }
      if (crashBeforeCursor) throw fail('CRASH', 'archive stopped before the cursor')
      await mutate(state => {
        const task = records.find(record => record.header.kind === 'task')
        if (task && job.endSeq >= (state.cursors[job.event.sessionId] ?? -1)) {
          state.activeTasks = { ...state.activeTasks, [job.event.sessionId]: task.header.id }
        }
        state.pending = state.pending.filter(item => item.key !== job.key)
        if (!state.done.includes(job.key)) state.done.push(job.key)
        const cursor = state.cursors[job.event.sessionId] ?? -1
        if (job.event.endSeq > cursor) state.cursors[job.event.sessionId] = job.event.endSeq
      })
    } catch (error) {
      if (error.code === 'CRASH' || error.code === 'ABORT') throw error
      tried.add(job.key)
      await mutate(state => {
        const current = state.pending.find(item => item.key === job.key)
        if (!current) return
        current.attempts += 1
        current.status = current.attempts >= maxAttempts ? 'needs-retry' : 'ready'
        current.error = error.code ?? 'ERROR'
      })
    }
  }
  async function drain() {
    if (closed) return { status: 'closed' }
    if (draining) return draining
    const tried = new Set()
    draining = (async () => {
      let started = 0
      while (started < capacity) {
        if (controller.signal.aborted) throw fail('ABORT', 'archive queue is closed')
        const processed = await withFileLock(stateFile + '.worker', async () => {
          const job = nextJob(await load(), tried)
          if (!job) return false
          await run(job, tried)
          return true
        }, { waitMs: 10_000, signal: controller.signal })
        if (!processed) return { status: 'idle', started }
        started += 1
      }
      return { status: started >= capacity ? 'batched' : 'idle', started }
    })().finally(() => { draining = null })
    return draining
  }

  return {
    repository,
    accept: (event, capture) => enqueue(event, false, capture),
    drain,
    async importHistory(request) {
      const { workspace, from, to, events } = request ?? {}
      if (typeof workspace !== 'string' || workspace === '' || typeof from !== 'string' || typeof to !== 'string' || !Array.isArray(events))
        throw new Error('history import requires a workspace and a time range')
      if (workspace !== scopeKey.workspace) throw new Error('history import workspace is closed')
      if (from > to) throw new Error('history import range is reversed')
      for (const event of events) {
        classify(event, true)
        if (typeof event.time !== 'string' || event.time < from || event.time > to)
          throw new Error('event outside import range')
      }
      const results = []
      for (const event of events) results.push(await enqueue(event, true))
      return results
    },
    retry(key) {
      return mutate(state => {
        const job = state.pending.find(item => item.key === key)
        if (!job || !['needs-retry','needs-review'].includes(job.status)) return { status: 'absent' }
        job.attempts = 0
        job.status = 'ready'
        job.error = null
        return { status: 'ready' }
      })
    },
    inspect: load,
    close() {
      closed = true
      controller.abort(fail('ABORT', 'archive queue is closed'))
    },
  }
}
