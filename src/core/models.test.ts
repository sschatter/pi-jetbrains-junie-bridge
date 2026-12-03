import { describe, expect, it } from 'vitest'
import { buildProviderModels, KNOWN_GRAZIE_MODELS } from './models'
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
      why: 'openai accepts reasoning_effort none, so "off" disables reasoning',
      off: 'none',
    },
    {
      family: 'grok',
      why: 'grok rejects reasoning_effort none, so "off" maps to the lowest accepted effort',
      off: null,
    },
  ]
  it.each(cases)('maps off to $off on $family', ({ family, off }) => {
    const models = buildProviderModels(family, PORT)

    expect(models.map((m) => [m.id, m.thinkingLevelMap?.off] as const)).toEqual(models.map((m) => [m.id, off] as const))
  })

  it('leaves claude and gemini without a thinking level map setting it to default instead', () => {
    const models = [...buildProviderModels('claude', PORT), ...buildProviderModels('gemini', PORT)]

    expect(models.every((m) => m.thinkingLevelMap === undefined)).toBe(true)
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
  // getModelMeta throws for ids without an explicit entry: guessed params
  // would silently mis-configure the model in pi. The per-model params are
  // pinned by the family snapshots; what deserves an example is where the
  // table deliberately diverges within a family.
  it('gives haiku the smaller output budget', () => {
    const haiku = buildProviderModels('claude', PORT).find((m) => m.id === 'claude-haiku-5-5')

    expect(haiku).toMatchObject({ id: 'claude-haiku-5-5', maxTokens: 64000 })
  })

  describe('has explicit metadata for every known model', () => {
    // a new model without a MODEL_METADATA entry would crash the provider
    // registration; this test pins the invariant before that happens
    it.each(FAMILIES)('on $0', (family) => {
      expect(() => buildProviderModels(family, PORT)).not.toThrow()
    })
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
