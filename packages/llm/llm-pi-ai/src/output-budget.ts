/**
 * Request-level output budgeting for fixed-capacity OpenAI-compatible gateways.
 *
 * A gateway that enforces `input tokens + max_tokens <= contextWindow` rejects
 * the whole request when the sum overflows, even though only the *output* part
 * is negotiable. Harness historically sent one fixed per-request `maxTokens`
 * (the model's advertised output capability or the session's configured cap),
 * so a long conversation made every request fail with
 * `CONTEXT_WINDOW_EXCEEDED` while a short one left most of the window unused —
 * and a fixed low cap truncated long tool-call bodies with `finish_reason:
 * "length"`. Both outcomes come from treating the window as two independent
 * budgets instead of one shared one.
 *
 * This module prices the exact pi-ai context that is about to be dispatched
 * and derives the largest output cap that still fits. The cap is only ever
 * *lowered*: a caller asking for fewer tokens than the remaining capacity keeps
 * its choice. Raising the configured cap is what lets short-input requests use
 * the whole window; this module guarantees that raising it can never overflow.
 *
 * @module dsh-llm-pi-ai/output-budget
 */

import type { Context as PiContext } from '@earendil-works/pi-ai'

/** Character density shared with `dsh-token-meter`'s estimation heuristic. */
export const CHARS_PER_TOKEN = 4

/** Framing allowance for role tags, tool wrappers and chat-template markers. */
export const REQUEST_FRAMING_TOKENS = 8

/**
 * Fraction of the model window held back for tokenizer drift between this
 * heuristic and the gateway's own counter. A ratio, not a constant, so the
 * reserve scales with the deployment instead of dwarfing a 32K window.
 */
export const DEFAULT_SAFETY_MARGIN_RATIO = 0.03

/** Absolute floor for the drift reserve on very small windows. */
export const DEFAULT_MIN_SAFETY_MARGIN_TOKENS = 512

/**
 * Smallest completion worth dispatching. Below this, clamping cannot rescue
 * the request: the model stops with `finish_reason: "length"` after a handful
 * of tokens, and the agent records that as a sticky `max-tokens` turn end that
 * the UI, SDK and downstream drivers all treat as failure. A one-token cap is
 * strictly worse than leaving the caller's cap alone, because an oversized
 * input is the real problem (compaction owns it) and a gateway 400 is an
 * actionable error. It also keeps routes working when the declared capacity
 * understates the gateway's real window — a common small-context setup error.
 */
export const MIN_USEFUL_COMPLETION_TOKENS = 512

/** Inputs needed to size one request's completion budget. */
export interface OutputBudgetInput {
  /** The exact pi-ai context (system prompt, messages, tools) about to be sent. */
  readonly context: PiContext
  /** Adapter-declared capacity of the target model. */
  readonly contextWindow: number
  /** Caller's output cap, or the model capability it falls back to. */
  readonly requestedMaxTokens: number
}

/** The resolved cap plus the figures that produced it, for diagnostics. */
export interface OutputBudget {
  /** Value to send as `max_tokens`; never lets a viable request overflow the window. */
  readonly maxTokens: number
  /** Estimated input tokens, including framing. */
  readonly inputTokens: number
  /** Tokens left for the completion after the safety margin; never negative. */
  readonly availableTokens: number
  /** Drift reserve withheld from the completion. */
  readonly marginTokens: number
  /** Whether the caller's cap had to be reduced. */
  readonly clamped: boolean
  /** Headroom cannot fund a usable completion, so the cap was left untouched. */
  readonly insufficient: boolean
}

/**
 * Conservatively price a pi-ai context in tokens.
 *
 * `JSON.stringify` covers the system prompt, every message block and the tool
 * schemas in one pass and stays in sync with whatever `toPiContext` projects.
 * Binary content (base64 images) is deliberately over-counted: over-estimating
 * input only shrinks the completion, while under-estimating it can overflow the
 * gateway. Text-only routes — the small-context case this budgeting targets —
 * are priced accurately.
 * @param context - final projected request context.
 * @returns upper-bound input token count.
 */
export function estimateRequestTokens(context: PiContext): number {
  return Math.ceil(JSON.stringify(context).length / CHARS_PER_TOKEN) + REQUEST_FRAMING_TOKENS
}

/**
 * Fit a completion cap into the window that actually remains.
 *
 * The drift reserve is `max(minMarginTokens, ceil(contextWindow * marginRatio))`.
 * The completion then takes `min(requestedMaxTokens, contextWindow - input -
 * reserve)`. When that remainder is below {@link MIN_USEFUL_COMPLETION_TOKENS}
 * the cap is left untouched instead of being shrunk to a token or two, because
 * no output cap can repair an input that already fills the declared window.
 * @param input - projected context, model capacity and caller's cap.
 * @returns the cap to dispatch and the figures behind it.
 */
export function resolveOutputBudget(input: OutputBudgetInput): OutputBudget {
  const { context, contextWindow, requestedMaxTokens } = input
  const inputTokens = estimateRequestTokens(context)
  const marginTokens = Math.max(
    DEFAULT_MIN_SAFETY_MARGIN_TOKENS,
    Math.ceil(contextWindow * DEFAULT_SAFETY_MARGIN_RATIO),
  )
  const remaining = contextWindow - inputTokens - marginTokens
  const availableTokens = Math.max(0, remaining)
  // A projected input at (or beyond) the declared window is a compaction
  // problem, not a completion-cap problem. Dispatching `max_tokens: 1` only
  // guarantees an immediate length truncation and a sticky failed turn.
  if (remaining < MIN_USEFUL_COMPLETION_TOKENS) {
    return {
      maxTokens: requestedMaxTokens,
      inputTokens,
      availableTokens,
      marginTokens,
      clamped: false,
      insufficient: true,
    }
  }
  const maxTokens = Math.min(requestedMaxTokens, remaining)
  return {
    maxTokens,
    inputTokens,
    availableTokens,
    marginTokens,
    clamped: maxTokens < requestedMaxTokens,
    insufficient: false,
  }
}

/** One request whose completion cap was reduced, or could not be fitted. */
export interface OutputBudgetDiagnostic {
  readonly provider: string
  readonly model: string
  readonly contextWindow: number
  readonly inputTokens: number
  readonly requestedMaxTokens: number
  readonly maxTokens: number
  readonly availableTokens: number
  readonly marginTokens: number
  readonly insufficient: boolean
}
