import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setupServer } from 'msw/node'
import { delay, http, HttpResponse } from 'msw'
import { fc, it as itProp } from '@fast-check/vitest'
import {
  fetchAuthTest,
  forwardAnthropic,
  forwardGoogle,
  forwardResponses,
  probeAllModels,
  UnsupportedModelError,
} from './grazie-api'

const UPSTREAM = 'https://ingrazzio-cloud-prod.labs.jb.gg'
const AUTH = 'Bearer test-key'

const server = setupServer()

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => {
  server.resetHandlers()
})
afterAll(() => server.close())

describe('forwardResponses', () => {
  const responsesEndpoint = `${UPSTREAM}/v1/responses`

  it('posts to the Responses API with openai routing headers', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.post(responsesEndpoint, ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        return HttpResponse.json({ ok: true })
      }),
    )

    const res = await forwardResponses({ model: 'openai-gpt-6-sol', input: [], stream: false }, AUTH)

    expect(res.status).toBe(200)
    expect(seen['x-llm-model']).toBe('openai')
  })

  it('sanitizes the payload and resolves the model id', async () => {
    const seen: Record<string, unknown> = {}
    server.use(
      http.post(responsesEndpoint, async ({ request }) => {
        seen['body'] = await request.json()
        return HttpResponse.json({})
      }),
    )
    // a realistic pi-ai request: allowed fields, plus the unsupported
    // extras pi sends that Grazie's strict schema would reject
    const payload = {
      model: 'openai-gpt-6-sol',
      input: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'high' },
      temperature: 0.7,
      service_tier: 'auto',
      max_output_tokens: 4096,
      stream: false,
    }

    await forwardResponses(payload, AUTH)

    const body = seen['body'] as Record<string, unknown>
    // allow-listed fields survive untouched
    expect(body.input).toEqual([{ role: 'user', content: 'hi' }])
    expect(body.reasoning).toEqual({ effort: 'high' })
    expect(body.temperature).toBe(0.7)
    // not in the allow-list, dropped to avoid strict-deserialization errors
    expect(body.service_tier).toBeUndefined()
    expect(body.max_output_tokens).toBeUndefined()
  })

  describe('resolves model ids to their upstream names', () => {
    // mapped ids get rewritten, unknown ids pass through unchanged.
    // `why` documents the reason each case exists; it is not used in the test.
    it.each([
      { model: 'openai-gpt-6-luna', resolved: 'gpt-6-luna', why: 'dashed version rewrites to dotted upstream name' },
      { model: 'openai-gpt-5-6-sol', resolved: 'gpt-5.6-sol', why: 'dashed version rewrites to dotted upstream name' },
      { model: 'grok-4-6', resolved: 'grok-4.6', why: 'same dot rule, grok family' },
      {
        model: 'openai-gpt-9-omega',
        resolved: 'openai-gpt-9-omega',
        why: 'unknown id passes through; future models work without a map entry',
      },
    ])('$model resolves to $resolved', async ({ model, resolved }) => {
      const seen: Record<string, unknown> = {}
      server.use(
        http.post(responsesEndpoint, async ({ request }) => {
          seen['model'] = ((await request.json()) as Record<string, unknown>).model
          return HttpResponse.json({})
        }),
      )

      await forwardResponses({ model, input: [], stream: false }, AUTH)

      expect(seen['model']).toBe(resolved)
    })
  })

  it('routes grok models with the grok header', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.post(responsesEndpoint, ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        return HttpResponse.json({})
      }),
    )

    await forwardResponses({ model: 'grok-4-6', input: [], stream: false }, AUTH)

    expect(seen['x-llm-model']).toBe('grok')
  })

  it('rejects models of the wrong family', async () => {
    server.use(http.post(responsesEndpoint, () => new HttpResponse(null, { status: 500 })))

    const call = forwardResponses({ model: 'claude-sonnet-5', messages: [], stream: false }, AUTH)

    await expect(call).rejects.toThrow(UnsupportedModelError)
    await expect(call).rejects.toThrow('/v1/responses')
  })
})

describe('forwardAnthropic', () => {
  const messagesEndpoint = `${UPSTREAM}/v1/messages`

  describe('posts with anthropic headers and sanitizes system blocks', () => {
    it.each([
      { system: 'BLEGH', expected: 'BLEGH', why: 'not an array, just pass through' },
      { system: ['foo', true], expected: ['foo', true], why: 'array with garbage, just pass through' },
      {
        system: [{ cache_control: { type: 'ephemeral', ttl: true }, foo: 'bar' }],
        expected: [{ cache_control: { type: 'ephemeral' }, foo: 'bar' }],
        why: 'cache_control reduced to type, anything else just passed through',
      },
    ])('$why', async ({ system, expected }) => {
      const seen: Record<string, unknown> = {}
      server.use(
        http.post(messagesEndpoint, async ({ request }) => {
          seen['x-llm-model'] = request.headers.get('x-llm-model')
          seen['body'] = await request.json()
          return HttpResponse.json({})
        }),
      )
      const payload = {
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1024,
        stream: false,
        system,
      }

      await forwardAnthropic(payload, AUTH)

      expect(seen['x-llm-model']).toBe('anthropic')

      const body = seen['body'] as Record<string, unknown>

      // allow-listed fields survive untouched
      expect(body.messages).toEqual([{ role: 'user', content: 'hi' }])
      expect(body.max_tokens).toBe(1024)
      // cache_control is reduced to its type; the upstream schema is strict
      expect(body.system).toEqual(expected)
    })
  })

  it('rejects models of the wrong family', async () => {
    const call = forwardAnthropic({ model: 'openai-gpt-6-sol', input: [], stream: false }, AUTH)

    await expect(call).rejects.toThrow(UnsupportedModelError)
    await expect(call).rejects.toThrow('/v1/messages')
  })
})

describe('forwardGoogle', () => {
  const googleEndpoint = `${UPSTREAM}/v1beta1/projects/jetbrains-grazie/locations/global/publishers/google/models/gemini-4-neon:generateContent`

  it('posts to the Vertex-style path with google routing headers', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.post(googleEndpoint, ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        return HttpResponse.json({})
      }),
    )

    const res = await forwardGoogle('gemini-4-neon', 'generateContent', '', '{"contents":[]}', AUTH)

    expect(res.status).toBe(200)
    expect(seen['x-llm-model']).toBe('google')
  })

  it('rejects non-google models', async () => {
    const call = forwardGoogle('claude-sonnet-5', 'generateContent', '', '{}', AUTH)

    await expect(call).rejects.toThrow(UnsupportedModelError)
    await expect(call).rejects.toThrow('/google/v1beta')
  })
})

describe('fetchAuthTest', () => {
  it('calls /auth/test with the bearer header', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.get(`${UPSTREAM}/auth/test`, ({ request }) => {
        seen['authorization'] = request.headers.get('authorization')
        return HttpResponse.json({ balanceLeft: 1 })
      }),
    )

    const res = await fetchAuthTest(AUTH)

    expect(res.status).toBe(200)
    expect(seen['authorization']).toBe(AUTH)
  })
})

describe('probeAllModels', () => {
  const googleEndpoint = `${UPSTREAM}/v1beta1/projects/jetbrains-grazie/locations/global/publishers/google/models/:model:generateContent`

  it('probes every known model on its family route', async () => {
    const seen: string[] = []
    server.use(
      http.post(`${UPSTREAM}/v1/messages`, ({ request }) => {
        seen.push(`/v1/messages ${new URL(request.url).searchParams.toString()}`)
        return HttpResponse.json({})
      }),
      http.post(`${UPSTREAM}/v1/responses`, () => {
        seen.push('/v1/responses')
        return HttpResponse.json({})
      }),
      http.post(googleEndpoint, () => {
        seen.push('google')
        return HttpResponse.json({})
      }),
    )

    const { results } = await probeAllModels(AUTH)

    expect(results).not.toHaveLength(0)
    expect(results).toMatchObject(results.map((r) => ({ id: r.id, ok: true })))
    // every family was routed to its own endpoint
    expect(seen).toContain('/v1/messages ')
    expect(seen).toContain('/v1/responses')
    expect(seen).toContain('google')
  })

  it('reports a connection failure with status 0 and the error message', async () => {
    // HttpResponse.error() makes the messages fetch itself reject, which
    // probeModel must turn into a result, not a crash
    server.use(
      http.post(`${UPSTREAM}/v1/messages`, () => HttpResponse.error()),
      http.post(`${UPSTREAM}/v1/responses`, () => HttpResponse.json({})),
      http.post(googleEndpoint, () => HttpResponse.json({})),
    )

    const { results } = await probeAllModels(AUTH)

    const claude = results.filter((r) => r.id.startsWith('claude-'))
    expect(claude).toMatchObject(claude.map((r) => ({ id: r.id, ok: false, status: 0, error: anyStr })))
  })

  it('reports a probe timeout as a failed result, not a hang', async () => {
    server.use(
      // slower than the per-probe timeout the test passes below
      http.post(`${UPSTREAM}/v1/messages`, async () => {
        await delay(200)
        return HttpResponse.json({})
      }),
      http.post(`${UPSTREAM}/v1/responses`, () => {
        return HttpResponse.json({})
      }),
      http.post(googleEndpoint, () => HttpResponse.json({})),
    )

    const { results } = await probeAllModels(AUTH, 50)

    const claude = results.filter((r) => r.id.startsWith('claude-'))
    const openai = results.filter((r) => r.id.startsWith('openai-') || r.id.startsWith('grok-'))
    // AbortSignal.timeout surfaces as a TimeoutError naming the abort
    expect(claude).toMatchObject(
      claude.map((r) => ({
        id: r.id,
        ok: false,
        status: 0,
        error: containsStr('aborted'),
      })),
    )
    // the other families still completed normally
    expect(openai).toMatchObject(openai.map((r) => ({ id: r.id, ok: true })))
  })

  it.each([
    {
      body: JSON.stringify({ message: 'no active licence' }),
      status: 403,
      error: 'no active licence',
      why: 'a string message wins',
    },
    { body: 'quota gone', status: 429, error: 'quota gone', why: 'a non-JSON body is kept' },
    { body: '   ', status: 502, error: 'HTTP 502', why: 'an empty body falls back to the status' },
  ])('$why', async ({ body, status, error }) => {
    server.use(
      http.post(`${UPSTREAM}/v1/messages`, () => new HttpResponse(body, { status })),
      http.post(`${UPSTREAM}/v1/responses`, () => HttpResponse.json({})),
      http.post(googleEndpoint, () => HttpResponse.json({})),
    )

    const { results } = await probeAllModels(AUTH)

    const claude = results.filter((r) => r.id.startsWith('claude-'))
    expect(claude).not.toHaveLength(0)
    expect(claude).toMatchObject(claude.map((r) => ({ id: r.id, ok: false, status, error })))
  })
})

describe('sanitization properties', () => {
  // Property tests: for arbitrary payloads, only allow-listed fields may
  // pass, and those that pass keep their value untouched. The forwarder's
  // family guard constrains the model prefix, so generate within one family.

  // Deliberate copies of the upstream-accepted field lists: if the
  // production allow-list drifts from this documented contract, the property
  // tests fail.
  const RESPONSES_FIELDS = new Set([
    'input',
    'instructions',
    'metadata',
    'tools',
    'tool_choice',
    'include',
    'reasoning',
    'text',
    'response_format',
    'parallel_tool_calls',
    'prompt_cache_key',
    'prompt_cache_retention',
    'previous_response_id',
    'store',
    'stream',
    'temperature',
    'top_p',
    'cache_control',
  ])
  const ANTHROPIC_FIELDS = new Set([
    'model',
    'messages',
    'max_tokens',
    'system',
    'metadata',
    'stop_sequences',
    'stream',
    'temperature',
    'top_p',
    'top_k',
    'tools',
    'tool_choice',
    'thinking',
    'output_config',
  ])

  /** A field map mixing a guaranteed, random subset of `allowed` (each with
   *  an arbitrary JSON value) with random noise keys outside it. The
   *  guaranteed subset makes the properties bidirectional: allowed fields
   *  must never be dropped, noise fields must never leak through. */
  const fieldsArb = (allowed: Set<string>) =>
    fc
      .uniqueArray(fc.constantFrom(...[...allowed].filter((k) => k !== 'model')), { minLength: 1 })
      .chain((allowedKeys) =>
        fc
          .dictionary(
            fc.string({ minLength: 1 }).filter((k) => k !== 'model' && !allowedKeys.includes(k)),
            fc.jsonValue(),
          )
          .map((noise) => {
            const allowedFields: Record<string, unknown> = {}
            for (const k of allowedKeys) allowedFields[k] = fc.sample(fc.jsonValue(), 1)[0]
            return { ...noise, ...allowedFields }
          }),
      )

  describe('responses: passes only allow-listed fields, values intact', () => {
    const arb = { model: fc.constantFrom('openai-gpt-6-sol', 'grok-4-6'), fields: fieldsArb(RESPONSES_FIELDS) }
    itProp.prop(arb, { numRuns: 20 })('run', async ({ model, fields }) => {
      let sent: Record<string, unknown> | undefined
      server.use(
        http.post(`${UPSTREAM}/v1/responses`, async ({ request }) => {
          sent = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({})
        }),
      )

      await forwardResponses({ stream: false, ...fields, model }, AUTH)

      const keys = Object.keys(sent!)
      // no leaks: only allow-listed keys (model is rewritten separately)
      for (const k of keys) {
        expect(RESPONSES_FIELDS.has(k) || k === 'model', `key: ${k}`).toBe(true)
      }
      // no drops: every allow-listed field from the payload survived with its value.
      // The comparison is on the JSON round-trip, matching what the wire carries:
      // stringify normalizes -0 to 0, so comparing raw objects would false-fail.
      for (const [k, v] of Object.entries(fields)) {
        if (!RESPONSES_FIELDS.has(k)) {
          continue
        }
        const sentContent = JSON.stringify(sent![k])
        const inputContent = JSON.stringify(v)
        expect(sentContent, `key: ${k}`).toBe(inputContent)
      }
      expect(keys).toContain('model')
    })
  })

  describe('anthropic: passes only allow-listed fields, values intact', () => {
    const arb = { model: fc.constantFrom('claude-sonnet-5', 'claude-opus-5'), fields: fieldsArb(ANTHROPIC_FIELDS) }
    itProp.prop(arb, { numRuns: 20 })('run', async ({ model, fields }) => {
      let sent: Record<string, unknown> | undefined
      server.use(
        http.post(`${UPSTREAM}/v1/messages`, async ({ request }) => {
          sent = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({})
        }),
      )

      await forwardAnthropic({ stream: false, ...fields, model }, AUTH)

      const keys = Object.keys(sent!)
      // no leaks: only allow-listed keys (model is rewritten separately)
      for (const k of keys) {
        expect(ANTHROPIC_FIELDS.has(k), `key: ${k}`).toBe(true)
      }
      // no drops: same JSON round-trip comparison as above
      for (const [k, v] of Object.entries(fields)) {
        if (!ANTHROPIC_FIELDS.has(k)) {
          continue
        }
        const sentContent = JSON.stringify(sent![k])
        const inputContent = JSON.stringify(v)
        expect(sentContent, `key: ${k}`).toBe(inputContent)
      }
      // claude ids have no upstream mapping, so the model passes through unchanged
      expect(sent!['model']).toBe(model)
    })
  })
})

const containsStr = (s: string) => expect.stringContaining(s) as string
const anyStr = expect.any(String) as string
