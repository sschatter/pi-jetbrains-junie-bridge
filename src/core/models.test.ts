import { describe, expect, it } from 'vitest'
import { buildProviderModels, KNOWN_GRAZIE_MODELS, resolveUpstreamModelId } from './models'
import { fc, it as itProp } from '@fast-check/vitest'

const PORT = 4711
const FAMILIES = ['claude', 'openai', 'grok', 'gemini'] as const

describe('KNOWN_GRAZIE_MODELS', () => {
  it('assigns every model to exactly one family', () => {
    // every id must claim exactly one prefix: a typo'd id matches none and
    // silently drops out of every provider list; an ambiguous id would
    // appear in two provider lists
    const idsWithMatchCounts = KNOWN_GRAZIE_MODELS.map(
      (id) => [id, FAMILIES.filter((f) => id.startsWith(`${f}-`)).length] as const,
    )

    expect(idsWithMatchCounts).toEqual(KNOWN_GRAZIE_MODELS.map((id) => [id, 1] as const))
  })

  it('has no duplicate ids', () => {
    const unique = new Set(KNOWN_GRAZIE_MODELS)

    expect(unique.size).toBe(KNOWN_GRAZIE_MODELS.length)
  })

  it('covers all four families', () => {
    const covered = FAMILIES.filter((f) => KNOWN_GRAZIE_MODELS.some((id) => id.startsWith(`${f}-`)))

    expect(covered).toEqual(FAMILIES)
  })
})

describe('resolveUpstreamModelId', () => {
  it.each([
    { id: 'openai-gpt-6-2-astra', expected: 'gpt-6.2-astra', why: 'rewrites to upstream dotted name' },
    { id: 'grok-4-7', expected: 'grok-4.7', why: 'rewrites grok to upstream dotted name' },
    { id: 'claude-sonnet-5', expected: 'claude-sonnet-5', why: 'preserves unmapped claude id' },
    { id: 'gemini-4-neon', expected: 'gemini-4-neon', why: 'preserves unmapped gemini id' },
    { id: 'unknown-future-model', expected: 'unknown-future-model', why: 'passes unknown id through unchanged' },
  ])('resolves $id to $expected', ({ id, expected }) => {
    const resolved = resolveUpstreamModelId(id)

    expect(resolved).toBe(expected)
  })
})

describe('buildProviderModels', () => {
  describe('returns ids of only the requested family', () => {
    it.each(FAMILIES)('on $0', (family) => {
      const models = buildProviderModels(family, PORT)

      expect(models.map((m) => m.id)).toEqual(KNOWN_GRAZIE_MODELS.filter((id) => id.startsWith(`${family}-`)))
    })
  })

  describe('routes every model to its family endpoint', () => {
    // pi-ai decides which client talks to the bridge by these two fields:
    // the anthropic-messages client appends the full path itself (bare
    // origin), the google-genai SDK appends /models/<id>:<method> (google
    // prefix), and openai-responses inherits the provider /v1 base.
    it.each([
      { family: 'claude', api: 'anthropic-messages', baseUrl: `http://localhost:${PORT}` },
      { family: 'openai', api: 'openai-responses', baseUrl: `http://localhost:${PORT}/v1` },
      { family: 'grok', api: 'openai-responses', baseUrl: `http://localhost:${PORT}/v1` },
      { family: 'gemini', api: 'google-generative-ai', baseUrl: `http://localhost:${PORT}/google/v1beta` },
    ])('on $family', ({ family, api, baseUrl }) => {
      const models = buildProviderModels(family, PORT)

      expect(models.map((m) => [m.id, m.api, m.baseUrl] as const)).toEqual(
        models.map((m) => [m.id, api, baseUrl] as const),
      )
    })
  })
})

describe('buildProviderModels thinking levels', () => {
  const cases = [
    {
      family: 'openai',
      why: 'openai accepts reasoning_effort none, so off disables reasoning',
      off: 'none',
    },
    {
      family: 'grok',
      why: 'grok rejects reasoning_effort none, so off is disabled',
      off: null,
    },
  ]
  it.each(cases)('maps off to $off on $family', ({ family, off }) => {
    const models = buildProviderModels(family, PORT)

    expect(models.map((m) => [m.id, m.thinkingLevelMap?.off] as const)).toEqual(models.map((m) => [m.id, off] as const))
  })

  const claudeOffCases = [
    { id: 'claude-sonnet-5', off: undefined, why: 'supports disabling thinking' },
    { id: 'claude-opus-5', off: undefined, why: 'supports disabling thinking' },
    { id: 'claude-haiku-5-5', off: undefined, why: 'supports disabling thinking' },
    { id: 'claude-fable-5-1', off: null, why: 'fable rejects disabling thinking' },
    { id: 'claude-fable-5-2', off: null, why: 'fable rejects disabling thinking' },
    { id: 'claude-sonnet-5-5', off: null, why: 'sonnet 5.5 rejects disabling thinking' },
    { id: 'claude-opus-5-5', off: null, why: 'opus 5.5 rejects disabling thinking' },
  ]
  it.each(claudeOffCases)('maps off to $off on $id', ({ id, off }) => {
    const models = buildProviderModels('claude', PORT)
    const model = models.find((m) => m.id === id)

    expect(model?.thinkingLevelMap?.off).toBe(off)
  })

  it('exposes xhigh on openai and grok, omitting max', () => {
    const models = [...buildProviderModels('openai', PORT), ...buildProviderModels('grok', PORT)]

    expect(models.map((m) => [m.id, m.thinkingLevelMap?.xhigh, m.thinkingLevelMap?.max] as const)).toEqual(
      models.map((m) => [m.id, 'xhigh', undefined] as const),
    )
  })

  it('exposes xhigh and max on all claude models', () => {
    const models = buildProviderModels('claude', PORT)

    expect(models.map((m) => [m.id, m.thinkingLevelMap?.xhigh, m.thinkingLevelMap?.max] as const)).toEqual(
      models.map((m) => [m.id, 'xhigh', 'max'] as const),
    )
  })

  it('leaves gemini without a thinking level map setting it to default instead', () => {
    const models = buildProviderModels('gemini', PORT)

    expect(models.map((m) => [m.id, m.thinkingLevelMap] as const)).toEqual(
      models.map((m) => [m.id, undefined] as const),
    )
  })
})

describe('buildProviderModels compat flags', () => {
  it('sends no compat for gemini: the google client ignores them', () => {
    const models = buildProviderModels('gemini', PORT)

    expect(models.map((m) => [m.id, m.compat] as const)).toEqual(models.map((m) => [m.id, undefined] as const))
  })

  describe('gives openai and grok models the same compat', () => {
    const openAiModels = buildProviderModels('openai', PORT)
    const grokModels = buildProviderModels('grok', PORT)
    itProp.prop({
      openai: fc.constantFrom(...openAiModels),
      grok: fc.constantFrom(...grokModels),
    })('run', ({ openai, grok }) => {
      expect(grok.compat).toEqual(openai.compat)
      expect(openai.compat).toEqual({
        supportsDeveloperRole: false,
        supportsReasoningEffort: true,
        supportsUsageInStreaming: false,
      })
    })
  })
})

describe('buildProviderModels metadata', () => {
  // Per-model params are pinned by the family snapshots. This example is the
  // spot where the catalog deliberately diverges within a family.
  it('gives haiku the smaller output budget', () => {
    const haiku = buildProviderModels('claude', PORT).find((m) => m.id === 'claude-haiku-5-5')

    expect(haiku).toMatchObject({ id: 'claude-haiku-5-5', maxTokens: 64000 })
  })
})

describe('buildProviderModels family snapshots', () => {
  // The full registration payload per family. This is the only place pinning
  // per-model params (contextWindow, maxTokens, reasoning) en masse; the
  // behavior tests above pin the rules, this pins the catalog.
  describe('matches the snapshot', () => {
    it.each(FAMILIES)('on $0', (family) => {
      const models = buildProviderModels(family, PORT)

      expect(models).toMatchSnapshot()
    })
  })
})
