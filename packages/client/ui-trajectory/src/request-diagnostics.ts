/**
 * Diagnostic facts reconstructed from the durable Session log for one request.
 *
 * Everything here is derived from events that are already durable. Nothing is
 * a provider wire capture, a tokenizer count, or a live server measurement:
 * fields the log cannot supply are reported as `not recorded` / `not captured`
 * rather than being filled with a character count or a client-side estimate.
 * This keeps the 32K-window investigation honest about what it is looking at.
 *
 * @module @deepseek-ai/dsh-client-ui-trajectory/request-diagnostics
 */

import { deriveEventMessage, foldRequestHeader, foldSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction/types'

type MessageProjections = Parameters<typeof foldSurface>[1]
type RequestHeader = ReturnType<typeof foldRequestHeader>
type ProjectedMessage = NonNullable<ReturnType<typeof deriveEventMessage>>

const NOT_RECORDED = 'not recorded'
const NOT_CAPTURED = 'not captured'

/** JSON-serialized sizes in the two units the inspector can measure exactly. */
export interface Size {
  /** JavaScript UTF-16 code units; not tokens and not bytes. */
  readonly characters: number
  /** UTF-8 bytes of the same JSON text. */
  readonly utf8Bytes: number
}

/**
 * Measure one JSON-serialized value in the only two units the inspector can
 * report exactly. The result is deliberately not a tokenizer estimate.
 * @param value - the message, header field or tool definition to serialize.
 * @returns UTF-16 code units and UTF-8 bytes of the JSON text.
 */
export function sizeOf(value: unknown): Size {
  // `JSON.stringify` is typed `string` but returns undefined for undefined and
  // functions; widen to unknown so the runtime fallback is a real check.
  const serialized: unknown = JSON.stringify(value)
  const json = typeof serialized === 'string' ? serialized : ''
  return { characters: json.length, utf8Bytes: new TextEncoder().encode(json).length }
}

/** Read one event's payload through a JSON-shaped view without narrowing unions. */
function payload(event: SessionEvent): Record<string, unknown> {
  const data: unknown = event.data
  return data !== null && typeof data === 'object' ? data as Record<string, unknown> : {}
}

/**
 * Reconstruct the effective model-visible messages of one log prefix. Shared by
 * the inspector and its previous-request comparison so both use one fold.
 * @param prefix - durable events before the first attempt of a step.
 * @param projections - the Session registry's message projection registry.
 * @returns projected messages in surface order.
 */
export function messagesForPrefix(
  prefix: readonly SessionEvent[],
  projections: MessageProjections,
): ProjectedMessage[] {
  const surface = foldSurface(prefix, projections)
  const bySeq = new Map(prefix.map(event => [event.seq, event]))
  return surface.nodes.flatMap((seq) => {
    const event = bySeq.get(seq)
    const message = event === undefined ? null : deriveEventMessage(event, surface.projectedMessages)
    return message === null ? [] : [message]
  })
}

/** Inputs required to describe one step's request diagnostics. */
export interface RequestDiagnosticsInput {
  /** Full loaded Session log, used to find the previous step for the delta. */
  readonly allEvents: readonly SessionEvent[]
  /** Durable prefix in force before this step's first attempt. */
  readonly prefix: readonly SessionEvent[]
  /** Effective model-visible messages reconstructed from {@link prefix}. */
  readonly messages: readonly ProjectedMessage[]
  /** Folded request header in force at that prefix. */
  readonly header: RequestHeader
  /** The `step/start` event being inspected. */
  readonly stepStart: SessionEvent
  /** The boundary event that closed this step, when present. */
  readonly end: SessionEvent | undefined
  /** Events recorded between the step start and its boundary. */
  readonly outcome: readonly SessionEvent[]
  /** The `turn/end` event of the same turn, when present. */
  readonly turnEnd: SessionEvent | undefined
  /** Session registry projections, for the previous-step fold. */
  readonly messageProjections: MessageProjections
}

interface GroupSize extends Size {
  readonly key: string
  readonly count: number
}

/** Group exact JSON sizes by a caller-supplied classification key. */
function sizeBy(
  messages: readonly ProjectedMessage[],
  keyOf: (message: ProjectedMessage) => string,
): GroupSize[] {
  const sizes = new Map<string, GroupSize>()
  for (const message of messages) {
    const key = keyOf(message)
    const next = sizeOf(message)
    const current = sizes.get(key) ?? { key, count: 0, characters: 0, utf8Bytes: 0 }
    sizes.set(key, {
      key,
      count: current.count + 1,
      characters: current.characters + next.characters,
      utf8Bytes: current.utf8Bytes + next.utf8Bytes,
    })
  }
  return [...sizes.values()]
}

/** Sum exact JSON sizes without implying a token count. */
function totalSize(messages: readonly ProjectedMessage[]): Size {
  return messages.reduce<Size>((total, message) => {
    const next = sizeOf(message)
    return { characters: total.characters + next.characters, utf8Bytes: total.utf8Bytes + next.utf8Bytes }
  }, { characters: 0, utf8Bytes: 0 })
}

/** Read the producer kind without assuming the merge-extensible source union. */
function sourceKindOf(message: ProjectedMessage): string {
  const kind: unknown = message.source.kind
  return typeof kind === 'string' ? kind : 'unknown'
}

const ROLE_CATEGORIES: Record<string, string> = {
  system: 'system prompt',
  developer: 'developer',
  user: 'user',
  assistant: 'assistant',
  tool: 'tool result',
}

/**
 * Split model-visible input into the categories the 32K investigation needs.
 * Producers declare their own `source.kind`, so a user-role message from any
 * producer other than `user` is injected context rather than user-authored text.
 */
function categoryOf(message: ProjectedMessage): string {
  if (message.role === 'user' && sourceKindOf(message) !== 'user') return 'injected context'
  return ROLE_CATEGORIES[message.role] ?? 'other'
}

/** Extract provider-reported usage already durable in assistant events. */
function usageRecords(outcome: readonly SessionEvent[]): Record<string, unknown>[] {
  return outcome.flatMap((event) => {
    const usage = payload(event)['usage']
    return usage === undefined ? [] : [{ eventType: event.type, seq: event.seq, usage }]
  })
}

/** One `LlmFailure` already stored on the Session log, plus an optional reading of its text. */
export interface RecordedFailure {
  readonly eventType: string
  readonly seq: number
  /** Failure text stored on the event. This may be provider text after adapter flattening; it is not a separately captured HTTP body. */
  readonly message: string
  readonly code: string
  /** `LlmFailure.status` when the log stored one. */
  readonly httpStatus: number | 'not recorded'
  /**
   * Numbers taken from a failure sentence that states a context length and a
   * messages/completion split. Omitted when the text has no such sentence.
   * The numbers are a reading of `message`, not extra provider fields.
   */
  readonly parsedContextLimit?: {
    readonly contextLength: number
    readonly messageTokens: number
    readonly completionTokens: number
    readonly source: 'auxiliary parse of the recorded failure text'
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function failureFields(value: unknown): { message: string; code: string; httpStatus: number | undefined } | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const message = record['message']
  const code = record['code']
  if (typeof message !== 'string' || message.length === 0 || typeof code !== 'string' || code.length === 0) return undefined
  const status = record['status']
  return {
    message,
    code,
    httpStatus: typeof status === 'number' && Number.isInteger(status) ? status : undefined,
  }
}

// OpenAI-compatible gateways reject with this sentence. Other wordings stay
// unparsed so a guess cannot be shown as a measurement.
const LABELED_CONTEXT_LIMIT = /context length is (\d+) tokens\b[\s\S]{0,200}?\((\d+) in the messages, (\d+) in the completion\)/i

function parsedContextLimit(message: string): RecordedFailure['parsedContextLimit'] {
  const match = LABELED_CONTEXT_LIMIT.exec(message)
  if (match === null) return undefined
  return {
    contextLength: Number(match[1]),
    messageTokens: Number(match[2]),
    completionTokens: Number(match[3]),
    source: 'auxiliary parse of the recorded failure text',
  }
}

/**
 * Read `LlmFailure` facts already stored on attempt outcome events.
 *
 * `failure` covers provider retry records, `error` covers a top-level failure
 * object, and `reason.error` covers `turn/end`. Text that does not state the
 * labeled context split contributes no parsed numbers.
 * @param events - outcome events, including `turn/end` when it falls outside the step slice.
 * @returns one record per stored failure, in log order.
 */
export function readRecordedFailures(
  events: readonly { readonly type: string; readonly seq: number; readonly data: unknown }[],
): RecordedFailure[] {
  return events.flatMap((event) => {
    const data = asRecord(event.data)
    if (data === undefined) return []
    const reason = asRecord(data['reason'])
    const candidates = [
      data['failure'],
      data['error'],
      reason?.['kind'] === 'error' ? reason['error'] : undefined,
    ]
    return candidates.flatMap((candidate) => {
      const failure = failureFields(candidate)
      if (failure === undefined) return []
      const parsed = parsedContextLimit(failure.message)
      return [{
        eventType: event.type,
        seq: event.seq,
        message: failure.message,
        code: failure.code,
        httpStatus: failure.httpStatus ?? NOT_RECORDED,
        ...parsed === undefined ? {} : { parsedContextLimit: parsed },
      }]
    })
  })
}

/** Extract structured error facts already durable in the log. */
function errorRecords(outcome: readonly SessionEvent[], turnEnd: SessionEvent | undefined): Record<string, unknown>[] {
  const records = outcome.flatMap((event) => {
    const error = payload(event)['error']
    return error === undefined ? [] : [{ eventType: event.type, seq: event.seq, error }]
  })
  if (turnEnd === undefined) return records
  const reason = payload(turnEnd)['reason']
  if (reason === null || typeof reason !== 'object' || (reason as Record<string, unknown>)['kind'] !== 'error') return records
  return [...records, { eventType: 'turn/end', seq: turnEnd.seq, reason }]
}

/**
 * Build the diagnostic block for one request's Input inspection.
 *
 * The returned object is JSON-serializable and deliberately contains string
 * markers instead of fabricated numbers wherever the Session log has no data.
 * @param input - durable log slices and reconstructed values for one step.
 * @returns diagnostics grouped by capture level, model, budget, occupancy,
 *   input composition and outcome.
 */
export function buildRequestDiagnostics(input: RequestDiagnosticsInput): Record<string, unknown> {
  const { allEvents, prefix, messages, header, stepStart, end, outcome, turnEnd, messageProjections } = input
  const contextEvent = [...prefix].reverse().find(event => event.type === 'request/context')
  const context = contextEvent === undefined ? undefined : payload(contextEvent)
  const config = (header?.config ?? {}) as Record<string, unknown>
  const tools = header?.tools ?? []
  const toolSize = sizeOf(tools)
  const composition = totalSize(messages)

  const previousStart = [...allEvents].reverse()
    .find(event => event.type === 'step/start' && event.seq < stepStart.seq)
  let delta: Record<string, unknown> | null = null
  if (previousStart !== undefined) {
    const previousMessages = messagesForPrefix(
      allEvents.filter(event => event.seq < previousStart.seq), messageProjections,
    )
    const previous = totalSize(previousMessages)
    delta = {
      previousStepSeq: previousStart.seq,
      messageCount: messages.length - previousMessages.length,
      characters: composition.characters - previous.characters,
      utf8Bytes: composition.utf8Bytes - previous.utf8Bytes,
    }
  }

  const turnReason = turnEnd === undefined ? undefined : payload(turnEnd)['reason']
  const mappedKind = turnReason !== null && typeof turnReason === 'object'
    ? (turnReason as Record<string, unknown>)['kind'] : undefined
  const status = mappedKind ?? (end === undefined ? 'in progress' : 'step closed without a recorded turn end')
  const usage = usageRecords(outcome)
  const configMaxTokens = config['maxTokens']
  const failureEvents = turnEnd === undefined || outcome.some(event => event.seq === turnEnd.seq)
    ? outcome
    : [...outcome, turnEnd]
  const recordedFailures = readRecordedFailures(failureEvents)
  const recordedHttpStatus = recordedFailures.find(failure => failure.httpStatus !== NOT_RECORDED)?.httpStatus

  const compactionChecks = allEvents.filter(event => event.type === 'compaction/decision'
    && stepStart.type === 'step/start' && event.data.turn === stepStart.data.turn && event.data.step === stepStart.data.step)
  return {
    automaticCompaction: compactionChecks.length ? compactionChecks.map(event => event.data) : NOT_RECORDED,
    capture: {
      level: 'session-log reconstruction (durable events)',
      wireRequest: NOT_CAPTURED,
      wireRequestReason: 'The llm-pi-ai adapter does not persist the serialized provider HTTP body; this view is rebuilt from Session events and excludes provider protocol transformations.',
      completeness: 'partial — only fields already durable in the Session log are populated',
      privacy: 'No auth headers, cookies, tokens or URL credentials are collected; only existing durable Session payloads are shown.',
      persistence: 'Rebuilt from live or persisted Session events.',
    },
    units: {
      characters: 'JSON.stringify(message).length — JavaScript UTF-16 code units, NOT tokens and NOT bytes',
      utf8Bytes: 'new TextEncoder().encode(JSON.stringify(message)).length',
      tokens: 'unavailable — this inspector applies no tokenizer',
      note: 'Do not read character counts as token counts or as provider-reported usage.',
    },
    model: {
      declaredContextWindow: context?.['contextWindow'] ?? NOT_RECORDED,
      declaredContextWindowSource: context === undefined
        ? NOT_RECORDED
        : 'request/context — declared model capacity for input + output, not a live server reading',
      provider: context?.['provider'] ?? config['provider'] ?? NOT_RECORDED,
      model: context?.['model'] ?? config['model'] ?? NOT_RECORDED,
      config,
      configSource: header === undefined ? NOT_RECORDED : 'request/header log-only snapshot (latest before this attempt)',
      adapterDefaults: header?.adapterDefaults ?? null,
      toolDefinitionCount: tools.length,
      toolDefinitionSize: toolSize,
    },
    outputBudget: {
      capture: 'adapter-level calculation, not persisted in the Session log',
      algorithmVersion: 'llm-pi-ai/output-budget v2: input = ceil(JSON.stringify(PiContext).length / 4) + 8; margin = max(512, ceil(window * 0.03)); MIN_USEFUL_COMPLETION_TOKENS = 512',
      requestedMaxTokens: configMaxTokens ?? NOT_RECORDED,
      requestedMaxTokensSource: configMaxTokens === undefined
        ? NOT_RECORDED
        : 'request/header config — caller cap before adapter-level budgeting',
      estimatedInputTokens: NOT_RECORDED,
      adjustedMaxTokens: NOT_RECORDED,
      marginTokens: NOT_RECORDED,
      remainingTokens: NOT_RECORDED,
      clamped: NOT_RECORDED,
      insufficient: NOT_RECORDED,
      whereToLook: 'llm-pi-ai debug log line "llm-pi-ai: output budget for route ..." (process-local, not durable)',
      caveat: 'Client-side estimate; the gateway tokenizer and hard limit may differ.',
    },
    occupancy: {
      displayedPercent: NOT_RECORDED,
      formula: 'min(100, round(usedTokens / contextWindow * 100))',
      numeratorSource: 'token-meter ContextPressureProjection.projectedTokens ?? pressureTokens',
      denominatorSource: 'token-meter ContextPressureProjection.contextWindow',
      cappedAt100: true,
      sampling: 'pressure projection is a client-side UI value, not sampled into the Session log',
      note: 'The UI 100% is a client calculation, NOT live server window usage.',
    },
    input: {
      messageCount: messages.length,
      byRole: sizeBy(messages, message => message.role).map(({ key, ...size }) => ({ role: key, ...size })),
      byCategory: sizeBy(messages, categoryOf).map(({ key, ...size }) => ({ category: key, ...size })),
      bySourceKind: sizeBy(messages, sourceKindOf).map(({ key, ...size }) => ({ sourceKind: key, ...size })),
      totals: composition,
      toolDefinitions: { count: tools.length, ...toolSize },
      deltaFromPreviousRequest: delta,
      classificationNote: 'Derived from message.role and producer-owned message.source.kind. Tool definitions are counted separately from messages; a user-role message from a non-user producer is injected context. These are content categories, not provider tokenizer counts.',
    },
    outcome: {
      status,
      startedAt: stepStart.time,
      endedAt: end?.time ?? null,
      durationMs: end === undefined ? null : end.time - stepStart.time,
      finishReason: turnReason ?? NOT_RECORDED,
      finishReasonSource: turnEnd === undefined ? NOT_RECORDED : 'turn/end — mapped harness reason, not the raw provider stop reason',
      providerFinishReason: NOT_CAPTURED,
      httpStatus: recordedHttpStatus ?? NOT_RECORDED,
      httpStatusSource: recordedHttpStatus === undefined
        ? NOT_RECORDED
        : 'LlmFailure.status stored on a Session event — not a separately captured HTTP response',
      recordedFailures,
      recordedFailureText: recordedFailures[0]?.message ?? NOT_RECORDED,
      providerErrorBody: NOT_CAPTURED,
      errorRecords: errorRecords(outcome, turnEnd),
      usage,
      usageSource: usage.length === 0
        ? 'no provider usage recorded for this step'
        : 'assistant/message.usage — provider-reported, when the provider supplied it',
      partialOutput: 'raw assistant stream fragments remain in attemptsAndOutput',
      recordedEventTypes: [...new Set(outcome.map(event => event.type))],
    },
    wire: {
      serializedBody: NOT_CAPTURED,
      httpMethod: NOT_CAPTURED,
      targetUrl: NOT_CAPTURED,
      sentAt: NOT_CAPTURED,
      reason: 'No transport-boundary capture is installed in this build; see the implementation plan before treating these fields as observed.',
    },
  }
}
