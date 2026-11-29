/** Trajectory Host inspection of selected request logs and live tool results. */
import { addAbortListener } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { foldRequestHeader, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { buildRequestDiagnostics, messagesForPrefix, sizeOf } from './request-diagnostics.ts'
import type { SessionToolResultRequest, SessionToolResultValue } from './types.ts'

export type { SessionToolResultRequest, SessionToolResultValue } from './types.ts'

interface LiveResults {
  readonly values: Map<ToolCallId | number, JsonValue>
  readonly listeners: Set<(seq?: number) => void>
}

function emptyResults(): LiveResults {
  return { values: new Map(), listeners: new Set() }
}

/**
 * Sequence just past the last stored event.
 * A missing step boundary uses this so the prefix keeps the whole log, matching
 * `Session.seq` rather than the array length.
 * @param events - contiguous log the inspection is reading.
 * @returns exclusive end sequence; `0` when the log is empty.
 */
function logHorizon(events: readonly SessionEvent[]): number {
  const last = events.at(-1)
  // The caller has already found a step/start in this log, so the empty arm does not run.
  /* v8 ignore next -- step/start was found in this same log */
  if (last === undefined) return 0
  return last.seq + 1
}

/** A stored Session is absent. Checked by name so this host does not import the persistence implementation. */
function isMissingStoredSession(error: unknown): boolean {
  return error instanceof Error && error.name === 'SessionPersistenceNotFoundError'
}

/** Count limit for each live Session's transient tool results. */
export interface Config {
  /** Maximum retained results per Session, including values awaiting a result event. */
  maxResultsPerSession: number
}

/** Read-only Remote inspection of tool values produced in this Session lifetime. */
export default class SessionToolResults extends TypertRemoteService {
  static inject = ['sessions', 'typert']
  static Config: z<Partial<Config>, Config> = z.object({
    maxResultsPerSession: z.natural().min(1).default(1000),
  })
  private readonly results = new Map<Session, LiveResults>()
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - Owner of the live Session registry and tool result notifications.
   * @param config - Validated per-Session retention limit.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sessionToolResults', { namespace: 'toolResults' })
    ctx.on('tools/result', (exec, result) => {
      const session = exec.agent?.session
      if (result.isError || session === undefined || ctx.sessions.get(session.id) !== session) return
      const state = this.forSession(session)
      state.values.set(exec.callId, result.value)
      if (state.values.size <= config.maxResultsPerSession) return
      for (const oldest of state.values.keys()) {
        state.values.delete(oldest)
        if (typeof oldest === 'number') for (const listener of state.listeners) listener(oldest)
        break
      }
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      const callId = event.type === 'tool/result' ? event.data.message.toolCallId
        : event.type === 'tool/ptc-dispatch' ? event.data.subCallId : undefined
      if (callId === undefined) return
      const state = this.results.get(session)
      const value = state?.values.get(callId)
      if (state === undefined || value === undefined) return
      state.values.delete(callId)
      state.values.set(event.seq, value)
      for (const listener of state.listeners) listener(event.seq)
    }, { global: true })
    ctx.on('session/disposed', (session) => {
      const state = this.results.get(session)
      if (state === undefined) return
      this.results.delete(session)
      state.values.clear()
      for (const listener of state.listeners) listener()
    }, { global: true })
    ctx.effect(() => () => {
      this.lifetime.abort()
      for (const state of this.results.values()) state.values.clear()
      this.results.clear()
    }, 'tool-results: live values and followers')
  }

  private forSession(session: Session): LiveResults {
    let state = this.results.get(session)
    if (state === undefined) {
      state = emptyResults()
      this.results.set(session, state)
    }
    return state
  }

  private forRequest(request: SessionToolResultRequest): LiveResults {
    const session = this.ctx.sessions.get(request.sessionId)
    return session === undefined ? emptyResults() : this.forSession(session)
  }

  /**
   * Inspect historical step input or a live tool result.
   * A step/start sequence reconstructs the first attempt from its log prefix
   * and retains that snapshot until cancellation. Other sequences observe tool
   * values until eviction or Session disposal. Historical input reads may use a read-only persistence handle.
   * @param request - Authorized Session identity and step/start or result event sequence.
   * @param signal - Remote consumer lifetime.
   * @returns Current availability and changes until cancellation or service disposal.
   */
  @Remote({ mode: 'stream' })
  async *watch(request: SessionToolResultRequest, signal: AbortSignal): AsyncIterable<SessionToolResultValue> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    if (lifetime.aborted) return
    const session = this.ctx.sessions.get(request.sessionId)
    // Reconstructing an arbitrary past step's model-visible prefix needs the
    // complete event sequence up to that step: current surface/header
    // projections describe only the latest state, and no paged historical
    // reader is exposed to this host service yet.
    let events = session?.snapshotEvents()
    if (events === undefined && request.requestInput === true) {
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence !== undefined && !lifetime.aborted) {
        try {
          const reader = await persistence.open(request.sessionId, 'read', { signal: lifetime })
          try {
            events = (await reader.read(undefined, undefined, { signal: lifetime })).events
          } finally {
            await reader.close()
          }
        } catch (error: unknown) {
          if (lifetime.aborted) return
          if (!isMissingStoredSession(error)) throw error
        }
      }
    }
    const start = events?.find(event => event.seq === request.seq)
    if (events !== undefined && start?.type === 'step/start') {
      const horizon = logHorizon(events)
      const tail = events.filter(event => event.seq > start.seq)
      const boundary = tail.find(event => event.type === 'assistant/attempt' || event.type === 'assistant/message'
        || event.type === 'step/end' || event.type === 'turn/end')
      const prefix = events.filter(event => event.seq < (boundary?.seq ?? horizon))
      const messages = messagesForPrefix(prefix, this.ctx.sessions.messageProjections)
      const header = foldRequestHeader(prefix)
      const end = tail.find(event => event.type === 'step/end'
        || event.type === 'turn/end' || event.type === 'step/start')
      const outcome = tail.filter(event => event.seq < (end?.seq ?? horizon))
      const turnEnd = tail.find(event => event.type === 'turn/end' && event.data.turn === start.data.turn)
      const diagnostics = buildRequestDiagnostics({
        allEvents: events, prefix, messages, header, stepStart: start,
        end, outcome, turnEnd, messageProjections: this.ctx.sessions.messageProjections,
      })
      yield { available: true, value: JSON.stringify({
        reconstruction: 'Session log input before the first attempt; provider wire transformations are not included.',
        diagnostics,
        step: start.data,
        header,
        messages,
        messageSizes: messages.map((message, index) => {
          const size = sizeOf(message)
          return { index, role: message.role, characters: size.characters, utf8Bytes: size.utf8Bytes }
        }),
        attemptsAndOutput: outcome,
        end,
        turnEnd,
      }, null, 2) }
      // addAbortListener invokes the listener on the next tick even when the
      // signal is already aborted, so this cannot hang on a late cancellation.
      const cancelled = Promise.withResolvers<void>()
      using _abort = addAbortListener(lifetime, () => { cancelled.resolve() })
      await cancelled.promise
      return
    }
    const state = this.forRequest(request)
    let update = Promise.withResolvers<void>()
    const changed = (seq?: number): void => {
      if (seq === undefined || seq === request.seq) update.resolve()
    }
    state.listeners.add(changed)
    using _cancellation = addAbortListener(lifetime, () => { update.resolve() })
    try {
      while (!lifetime.aborted) {
        const value = state.values.get(request.seq)
        yield value === undefined ? { available: false } : { available: true, value }
        await update.promise
        update = Promise.withResolvers<void>()
      }
    } finally {
      state.listeners.delete(changed)
    }
  }
}
