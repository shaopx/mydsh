import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { OutputBudgetDiagnostic } from '../src/output-budget.ts'

const streamSimple = vi.hoisted(() => vi.fn())

// A hand-declared route is built by `createProvider` over the protocol table in
// `src/provider.ts`, so the table's lazy api module is the SDK boundary this
// test can observe. A catalog route dispatches through pi-ai's own provider and
// would not see this mock.
vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({ stream: streamSimple, streamSimple }),
}))

import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

afterEach(() => { streamSimple.mockReset() })

/** A hand-declared OpenAI-compatible route with one fully described model. */
function gatewayAdapter(onOutputBudget?: (detail: OutputBudgetDiagnostic) => void): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles({
      'local-gateway': {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:9/v1',
        models: [{ id: 'local-model', contextWindow: 8192, maxTokens: 1024 }],
      },
    }),
    resolveApiKey: () => Promise.resolve('test-key'),
    auth: memoryAuth(),
    ...onOutputBudget === undefined ? {} : { onOutputBudget },
  })
}

async function drain(
  adapter: PiAiAdapter,
  options: { system?: string; maxTokens?: number } = {},
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream({
    provider: 'local-gateway',
    model: 'local-model',
    messages: [],
    ...options,
  })) chunks.push(chunk)
  return chunks
}

describe('pi-ai SDK retry boundary', () => {
  it('pins one SDK attempt even when the installed provider currently defaults to zero retries', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    const chunks = await drain(gatewayAdapter())

    expect(streamSimple).toHaveBeenCalledOnce()
    expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0, apiKey: 'test-key' })
    // pi-ai reports a setup failure as a terminal in-stream error rather than
    // throwing, which the converter turns into the harness error finish.
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'mock SDK boundary' } },
    })
  })

  it('dispatches a hand-declared route to the endpoint and model its configuration describes', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter())

    expect(streamSimple.mock.calls[0]?.[0]).toMatchObject({
      id: 'local-model',
      provider: 'local-gateway',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      contextWindow: 8192,
      maxTokens: 1024,
    })
  })
})

describe('small-window output budgeting', () => {
  it('sends the model capability unchanged when the whole window is free', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter())

    expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 1024 })
  })

  it('fits the completion into the window left by a long prompt', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter(), { system: 'x'.repeat(28_000) })

    const sdkOptions = streamSimple.mock.calls[0]?.[2] as { maxTokens: number }
    expect(sdkOptions.maxTokens).toBeGreaterThanOrEqual(1)
    expect(sdkOptions.maxTokens).toBeLessThan(1024)
  })

  it('reports a clamped request through the diagnostic hook', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })
    const observed: OutputBudgetDiagnostic[] = []

    await drain(gatewayAdapter((detail) => { observed.push(detail) }), { system: 'x'.repeat(28_000) })

    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ provider: 'local-gateway', model: 'local-model', contextWindow: 8192 })
    expect(observed[0]?.maxTokens).toBeLessThan(1024)
  })

  it('never raises an explicit cap below the remaining capacity', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })

    await drain(gatewayAdapter(), { maxTokens: 64 })

    expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 64 })
  })

  it('keeps the cap instead of emitting a one-token completion on a full window', async () => {
    streamSimple.mockImplementation(() => { throw new Error('mock SDK boundary') })
    const observed: OutputBudgetDiagnostic[] = []

    await drain(gatewayAdapter((detail) => { observed.push(detail) }), { system: 'x'.repeat(30_000) })

    expect(streamSimple.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 1024 })
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({ insufficient: true, maxTokens: 1024, contextWindow: 8192 })
  })
})
