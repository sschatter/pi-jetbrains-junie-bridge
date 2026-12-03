import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import {
  extractErrorMessage,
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
  const payload = { model: 'openai-gpt-6-sol', input: [], service_tier: 'auto' }

  it('posts to the Responses API with openai routing headers', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.post(responsesEndpoint, ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        return HttpResponse.json({ ok: true })
      }),
    )

    const res = await forwardResponses(payload, AUTH)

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

    await forwardResponses(payload, AUTH)

    const body = seen['body'] as Record<string, unknown>

    // not in the allow-list — dropped
    expect(body.service_tier).toBeUndefined()
    expect(body.model).toBe('gpt-6-sol')
  })

  it('routes grok models with the grok header', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.post(responsesEndpoint, ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        return HttpResponse.json({})
      }),
    )

    await forwardResponses({ model: 'grok-4-6', input: [] }, AUTH)

    expect(seen['x-llm-model']).toBe('grok')
  })

  it('rejects models of the wrong family', async () => {
    server.use(http.post(responsesEndpoint, () => new HttpResponse(null, { status: 500 })))

    const call = forwardResponses({ model: 'claude-sonnet-5', messages: [] }, AUTH)

    await expect(call).rejects.toThrow(UnsupportedModelError)
    await expect(call).rejects.toThrow('/v1/responses')
  })
})

describe('forwardAnthropic', () => {
  const messagesEndpoint = `${UPSTREAM}/v1/messages`

  it('posts with anthropic headers and sanitizes system blocks', async () => {
    const seen: Record<string, unknown> = {}
    server.use(
      http.post(messagesEndpoint, async ({ request }) => {
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        seen['body'] = await request.json()
        return HttpResponse.json({})
      }),
    )

    await forwardAnthropic(
      {
        model: 'claude-sonnet-5',
        messages: [],
        system: [{ type: 'text', text: 'You are a tool.', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      },
      AUTH,
    )

    expect(seen['x-llm-model']).toBe('anthropic')

    // cache_control is reduced to its type — the upstream schema is strict
    const system = (seen['body'] as { system: Array<{ cache_control?: { type: string }; ttl?: string }> }).system
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(system[0].ttl).toBeUndefined()
  })

  it('rejects models of the wrong family', async () => {
    const call = forwardAnthropic({ model: 'openai-gpt-6-sol', input: [] }, AUTH)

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

    expect(results).toHaveLength(23)
    expect(results.every((r) => r.ok)).toBe(true)
    // every family was routed to its own endpoint
    expect(seen).toContain('/v1/messages ')
    expect(seen).toContain('/v1/responses')
    expect(seen).toContain('google')
  })

  it('reports failures with the upstream detail', async () => {
    server.use(
      http.post(`${UPSTREAM}/v1/messages`, () => HttpResponse.json({ message: 'no active licence' }, { status: 403 })),
      http.post(`${UPSTREAM}/v1/responses`, () => HttpResponse.json({})),
      http.post(googleEndpoint, () => HttpResponse.json({})),
    )

    const { results } = await probeAllModels(AUTH)
    const claude = results.filter((r) => r.id.startsWith('claude-'))

    expect(claude.every((r) => !r.ok)).toBe(true)
    expect(claude.map((r) => r.error)).toContain('no active licence')
  })
})

describe('extractErrorMessage', () => {
  it('joins the error chain', () => {
    const inner = new Error('connection refused')
    const cause = Object.assign(new Error('fetch failed'), { cause: inner, code: 'ECONNREFUSED' })
    const e = Object.assign(new Error('outer'), { cause })

    expect(extractErrorMessage(e)).toBe('outer — fetch failed — code=ECONNREFUSED — connection refused')
  })
})
