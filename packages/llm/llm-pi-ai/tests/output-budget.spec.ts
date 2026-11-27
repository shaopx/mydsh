import { describe, expect, it } from 'vitest'
import {
  CHARS_PER_TOKEN,
  DEFAULT_MIN_SAFETY_MARGIN_TOKENS,
  DEFAULT_SAFETY_MARGIN_RATIO,
  REQUEST_FRAMING_TOKENS,
  estimateRequestTokens,
  resolveOutputBudget,
} from '../src/output-budget.ts'

type PiContext = Parameters<typeof estimateRequestTokens>[0]

const contextOf = (text: string): PiContext => ({ messages: [], systemPrompt: text })

/** Price a context whose text is exactly `tokens` estimated tokens long. */
const contextOfSize = (tokens: number): PiContext => contextOf('x'.repeat(tokens * CHARS_PER_TOKEN))

const budget = (context: PiContext, contextWindow: number, requestedMaxTokens: number) =>
  resolveOutputBudget({ context, contextWindow, requestedMaxTokens })

describe('estimateRequestTokens', () => {
  it('prices the projected context with the shared framing allowance', () => {
    const empty = contextOf('')
    expect(estimateRequestTokens(empty)).toBe(
      Math.ceil(JSON.stringify(empty).length / CHARS_PER_TOKEN) + REQUEST_FRAMING_TOKENS,
    )
  })

  it('grows with the projected text', () => {
    expect(estimateRequestTokens(contextOf('x'.repeat(400))))
      .toBeGreaterThan(estimateRequestTokens(contextOf('')))
  })
})

describe('resolveOutputBudget', () => {
  it('keeps a caller cap that fits a roomy window', () => {
    const resolved = budget(contextOf(''), 1_000_000, 8_192)
    expect(resolved.maxTokens).toBe(8_192)
    expect(resolved.clamped).toBe(false)
    expect(resolved.marginTokens).toBe(Math.ceil(1_000_000 * DEFAULT_SAFETY_MARGIN_RATIO))
    expect(resolved.availableTokens).toBeGreaterThan(8_192)
  })

  it('uses the absolute margin floor on small windows', () => {
    const resolved = budget(contextOf(''), 8_192, 8_192)
    expect(resolved.marginTokens).toBe(DEFAULT_MIN_SAFETY_MARGIN_TOKENS)
    // A cap as large as the whole window must still leave room for input and margin.
    expect(resolved.maxTokens).toBe(8_192 - resolved.inputTokens - resolved.marginTokens)
    expect(resolved.clamped).toBe(true)
  })

  it('never lets input plus completion exceed a 32K gateway window', () => {
    // The reported failure was 28,029 input + 4,768 completion = 32,797 > 32,768.
    const resolved = budget(contextOfSize(28_029), 32_768, 4_768)
    expect(resolved.inputTokens).toBeGreaterThan(28_000)
    expect(resolved.clamped).toBe(true)
    expect(resolved.inputTokens + resolved.maxTokens).toBeLessThanOrEqual(32_768)
  })

  it('hands a short prompt most of the window for long tool-call bodies', () => {
    const resolved = budget(contextOfSize(16_000), 32_768, 16_384)
    expect(resolved.maxTokens).toBeGreaterThan(10_000)
    expect(resolved.inputTokens + resolved.maxTokens).toBeLessThanOrEqual(32_768)
  })

  it('still emits a well-formed cap when the input nearly fills the window', () => {
    const resolved = budget(contextOfSize(32_000), 32_768, 4_768)
    expect(resolved.maxTokens).toBe(1)
    expect(resolved.availableTokens).toBe(0)
    expect(resolved.clamped).toBe(true)
  })

  it('never raises an explicit cap below the remaining capacity', () => {
    const resolved = budget(contextOf(''), 32_768, 4_768)
    expect(resolved.maxTokens).toBe(4_768)
    expect(resolved.clamped).toBe(false)
  })
})
