import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { ReadableStreamDefaultReader } from 'node:stream/web'
import { startServer } from './server'
import {
  fetchAuthTest,
  forwardAnthropic,
  forwardGoogle,
  forwardResponses,
  probeAllModels,
  UnsupportedModelError,
} from './grazie-api'

vi.mock('./grazie-api', async (importOriginal) => ({
  // real errors and helpers; only the network functions are stubbed
  ...(await importOriginal<typeof import('./grazie-api')>()),
  forwardResponses: vi.fn(),
  forwardAnthropic: vi.fn(),
  forwardGoogle: vi.fn(),
  fetchAuthTest: vi.fn(),
  probeAllModels: vi.fn(),
}))

let server: Server
let port: number
const base = () => `http://localhost:${port}`

const AUTH = { Authorization: 'Bearer token' }

/** The three chat routes and their route-specific conventions, shared by the
 *  chat-route, error-mapping and google describe blocks. */
const chatRoutes = [
  {
    name: 'responses',
    route: '/v1/responses',
    forwarder: forwardResponses,
    jsonBody: { model: 'openai-gpt-6-sol', input: [] },
    sseBody: { model: 'openai-gpt-6-sol', input: [], stream: true },
    sseRoute: '/v1/responses',
  },
  {
    name: 'messages',
    route: '/v1/messages',
    forwarder: forwardAnthropic,
    jsonBody: { model: 'claude-sonnet-5', messages: [] },
    sseBody: { model: 'claude-sonnet-5', messages: [], stream: true },
    sseRoute: '/v1/messages',
  },
  {
    name: 'google',
    route: '/google/v1beta/models/gemini-4-neon:generateContent',
    forwarder: forwardGoogle,
    jsonBody: { contents: [] },
    // Google streaming: the SDK asks for streamGenerateContent with ?alt=sse,
    // the stream flag lives in the path, not the body.
    sseBody: { contents: [] },
    sseRoute: '/google/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
  },
]

beforeAll(async () => {
  ;({ server, port } = await startServer())
})

afterAll(() => server.close())

describe('routing', () => {
  it('identifies itself on the root route', async () => {
    const res = await fetch(base())

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('pi-junie proxy — running')
  })

  it('responds with 404s for unknown paths', async () => {
    const res = await fetch(`${base()}/nope`)

    expect(res.status).toBe(404)
    const body = (await res.json()) as { error: { type: string } }
    expect(body.error.type).toBe('not_found')
  })

  it('responds to CORS preflight with 204 and the full allow headers', async () => {
    const res = await fetch(base(), { method: 'OPTIONS' })

    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS')
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'Content-Type, Authorization, X-API-Key, anthropic-version',
    )
    expect(res.headers.get('access-control-max-age')).toBe('86400')
  })

  it('serves the OpenAI-style model list', async () => {
    const res = await fetch(`${base()}/v1/models`)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { object: string; data: Array<{ id: string }> }
    expect(body.object).toBe('list')
    // snapshot all available models. this will be updated when new models are added
    expect(body.data.map((m) => m.id)).toMatchSnapshot()
  })
})

describe('auth guard', () => {
  const authedRoutes = [
    { route: '/v1/responses', forwarder: forwardResponses, method: 'POST' as const, body: '{}' },
    {
      route: '/v1/messages',
      forwarder: forwardAnthropic,
      method: 'POST' as const,
      body: JSON.stringify({ model: 'claude-sonnet-5' }),
    },
    {
      route: '/google/v1beta/models/gemini-4-neon:generateContent',
      forwarder: forwardGoogle,
      method: 'POST' as const,
      body: '{"contents":[]}',
    },
    { route: '/junie/balance', forwarder: fetchAuthTest, method: 'GET' as const },
    { route: '/junie/test', forwarder: null, method: 'GET' as const },
  ]

  describe('rejects unauthenticated requests with 401', () => {
    it.each(authedRoutes)('on $route', async ({ route, forwarder, method, body }) => {
      const res = await fetch(`${base()}${route}`, { method, body })

      expect(res.status).toBe(401)
      if (forwarder) expect(forwarder).not.toHaveBeenCalled()
    })
  })
})

describe('chat routes', () => {
  describe('forwards the auth header', () => {
    it.each(chatRoutes)('on $name', async ({ route, forwarder, jsonBody }) => {
      vi.mocked(forwarder).mockResolvedValue(new Response('{}', { status: 200 }))

      const res = await fetch(`${base()}${route}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(jsonBody),
      })

      expect(res.status).toBe(200)
      const args = vi.mocked(forwarder).mock.calls.at(-1)!
      expect(args.at(-1)).toBe(AUTH.Authorization)
    })
  })

  describe('pipes a JSON response', () => {
    it.each(chatRoutes)('on $name', async ({ route, forwarder, jsonBody }) => {
      vi.mocked(forwarder).mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))

      const res = await fetch(`${base()}${route}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(jsonBody),
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
    })
  })

  describe('streams as SSE', () => {
    it.each(chatRoutes)('on $name', async ({ forwarder, sseBody, sseRoute }) => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder()
          for (const chunk of ['data: {"delta":"hel"}\n\n', 'data: {"delta":"lo"}\n\n']) {
            controller.enqueue(encoder.encode(chunk))
            await new Promise((r) => setTimeout(r, 10))
          }
          controller.close()
        },
      })
      vi.mocked(forwarder).mockResolvedValue(new Response(body, { status: 200 }))

      const res = await fetch(`${base()}${sseRoute}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(sseBody),
      })

      expect(res.headers.get('content-type')).toBe('text/event-stream')
      expect(await res.text()).toBe('data: {"delta":"hel"}\n\ndata: {"delta":"lo"}\n\n')
    })
  })

  describe('passes an upstream error through', () => {
    it.each(chatRoutes)('on $name', async ({ route, forwarder, jsonBody }) => {
      vi.mocked(forwarder).mockResolvedValue(new Response('quota gone', { status: 429 }))

      const res = await fetch(`${base()}${route}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(jsonBody),
      })

      expect(res.status).toBe(429)
      const body = (await res.json()) as { error: { message: string; type: string } }
      expect(body.error.message).toBe('quota gone')
      expect(body.error.type).toBe('upstream_error')
    })
  })

  describe('ends the response cleanly when the upstream stream has no body', () => {
    it.each(chatRoutes)('on $name', async ({ forwarder, sseBody, sseRoute }) => {
      vi.mocked(forwarder).mockResolvedValue(new Response(null, { status: 204 }))

      const res = await fetch(`${base()}${sseRoute}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(sseBody),
      })

      expect(res.status).toBe(204)
      expect(await res.text()).toBe('')
    })
  })

  describe('delivers the stream in multiple chunks, not one blob', () => {
    it.each(chatRoutes)('on $name', async ({ forwarder, sseBody, sseRoute }) => {
      // Chunk 2 is held back until the test has actually read chunk 1 --
      // intermediate buffering (Response → pipeSSE → socket → fetch) would
      // otherwise coalesce the two into a single read and the timing
      // assumption would be untestable.
      let firstChunkRead = () => {}
      const secondChunkGate = new Promise<void>((resolve) => (firstChunkRead = resolve))
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder()
          controller.enqueue(encoder.encode('data: {"delta":"hel"}\n\n'))
          await secondChunkGate
          controller.enqueue(encoder.encode('data: {"delta":"lo"}\n\n'))
          controller.close()
        },
      })
      vi.mocked(forwarder).mockResolvedValue(new Response(body, { status: 200 }))

      const res = await fetch(`${base()}${sseRoute}`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(sseBody),
      })

      const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>
      const first = await reader.read()
      firstChunkRead()
      const second = await reader.read()
      const third = await reader.read()

      const decoder = new TextDecoder()
      expect(decoder.decode(first.value)).toBe('data: {"delta":"hel"}\n\n')
      expect(second.done).toBe(false)
      expect(decoder.decode(second.value)).toBe('data: {"delta":"lo"}\n\n')
      expect(third.done).toBe(true)
    })
  })
  describe('stream parameter handling', () => {
    const streamCases = [
      { name: 'omits stream: defaults to false', body: { model: 'claude-sonnet-5' }, isStream: false },
      { name: 'explicit stream false', body: { model: 'claude-sonnet-5', stream: false }, isStream: false },
      { name: 'explicit stream true', body: { model: 'claude-sonnet-5', stream: true }, isStream: true },
    ]

    it.each(streamCases)('$name', async ({ body, isStream }) => {
      if (isStream) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {}\n\n'))
            controller.close()
          },
        })
        vi.mocked(forwardAnthropic).mockResolvedValueOnce(new Response(stream, { status: 200 }))
      } else {
        vi.mocked(forwardAnthropic).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      }

      const res = await fetch(`${base()}/v1/messages`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(body),
      })

      expect(res.status).toBe(200)
      const expectedContentType = isStream ? 'text/event-stream' : 'application/json'
      expect(res.headers.get('content-type')).toContain(expectedContentType)
    })
  })
})

describe('error mapping', () => {
  describe('maps forwarder errors to their HTTP responses', () => {
    it.each(chatRoutes)('on $name', async ({ route, forwarder, jsonBody }) => {
      const errors = [
        { error: new UnsupportedModelError('claude-sonnet-5', route), status: 400, type: 'invalid_request' },
        { error: new Error('boom'), status: 500, type: 'internal_error' },
      ]
      for (const { error, status, type } of errors) {
        vi.mocked(forwarder).mockRejectedValueOnce(error)

        const res = await fetch(`${base()}${route}`, {
          method: 'POST',
          headers: AUTH,
          body: JSON.stringify(jsonBody),
        })

        expect(res.status).toBe(status)
        const body = (await res.json()) as { error: { message: string; type: string } }
        expect(body.error.type).toBe(type)
        expect(body.error.message).toBe(error.message)
      }
    })
  })

  // on google, the body is just passed through. It won't be checked if it is valid json
  describe('rejects malformed JSON bodies with 400', () => {
    // on google, the body is just passed through. It won't be checked if it is valid json
    it.each(chatRoutes.filter((r) => r.name !== 'google'))('on $name', async ({ route }) => {
      const res = await fetch(`${base()}${route}`, {
        method: 'POST',
        headers: AUTH,
        body: 'not json',
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: { message: string; type: string } }
      expect(body.error.type).toBe('invalid_json')
      expect(body.error.message).toContain('not json')
    })
  })

  describe('rejects invalid payload shapes with 400', () => {
    const invalidPayloadCases = [
      { name: 'missing model', body: '{}', why: 'model property is required' },
      { name: 'empty model', body: '{"model":""}', why: 'model must not be empty' },
      { name: 'numeric model', body: '{"model":123}', why: 'model must be a string' },
      { name: 'null payload', body: 'null', why: 'payload must be an object' },
      { name: 'array payload', body: '[]', why: 'payload must be an object' },
      { name: 'numeric payload', body: '123', why: 'payload must be an object' },
      { name: 'string stream', body: '{"model":"claude-sonnet-5","stream":"true"}', why: 'stream must be a boolean' },
      { name: 'numeric stream', body: '{"model":"claude-sonnet-5","stream":1}', why: 'stream must be a boolean' },
    ]

    it.each(invalidPayloadCases)('$name', async ({ body }) => {
      const res = await fetch(`${base()}/v1/messages`, {
        method: 'POST',
        headers: AUTH,
        body,
      })

      expect(res.status).toBe(400)
      const resBody = (await res.json()) as { error: { message: string; type: string } }
      expect(resBody.error.type).toBe('invalid_request')
    })
  })
})

describe('google route', () => {
  it('404s on paths that do not match the model:method shape', async () => {
    const res = await fetch(`${base()}/google/v1beta/not-a-model`, {
      method: 'POST',
      headers: AUTH,
      body: '{}',
    })

    expect(res.status).toBe(404)
    const body = (await res.json()) as { error: { type: string } }
    expect(body.error.type).toBe('not_found')
  })

  it('accepts the API key via x-goog-api-key instead of Authorization', async () => {
    vi.mocked(forwardGoogle).mockResolvedValue(new Response('{}', { status: 200 }))

    const res = await fetch(`${base()}/google/v1beta/models/gemini-4-neon:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': 'google-key' },
      body: '{}',
    })

    expect(res.status).toBe(200)
    expect(forwardGoogle).toHaveBeenCalledWith('gemini-4-neon', 'generateContent', '', '{}', 'Bearer google-key')
  })
})

describe('diagnostics', () => {
  it('forwards the auth header to the balance lookup', async () => {
    vi.mocked(fetchAuthTest).mockResolvedValue(new Response('{}', { status: 200 }))

    const res = await fetch(`${base()}/junie/balance`, { headers: AUTH })

    expect(res.status).toBe(200)
    expect(fetchAuthTest).toHaveBeenCalledWith(AUTH.Authorization)
  })

  it('forwards the auth header to the model probes', async () => {
    vi.mocked(probeAllModels).mockResolvedValue({ totalMs: 1, results: [] })

    const res = await fetch(`${base()}/junie/test`, { headers: AUTH })

    expect(res.status).toBe(200)
    expect(probeAllModels).toHaveBeenCalledWith(AUTH.Authorization)
  })

  it('passes the balance snapshot through on success', async () => {
    const snapshot = { balanceLeft: 123, licenseType: 'AIP' }
    vi.mocked(fetchAuthTest).mockResolvedValue(new Response(JSON.stringify(snapshot), { status: 200 }))

    const res = await fetch(`${base()}/junie/balance`, { headers: AUTH })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(snapshot)
  })

  it('threads an upstream balance failure detail through', async () => {
    vi.mocked(fetchAuthTest).mockResolvedValue(
      new Response(JSON.stringify({ message: 'no active licence' }), { status: 403 }),
    )

    const res = await fetch(`${base()}/junie/balance`, { headers: AUTH })

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { message: string; type: string } }
    expect(body.error.message).toContain('no active licence')
    expect(body.error.type).toBe('upstream_error')
  })

  it('keeps the status and drops the separator when the upstream body is empty', async () => {
    vi.mocked(fetchAuthTest).mockResolvedValue(new Response('', { status: 502 }))

    const res = await fetch(`${base()}/junie/balance`, { headers: AUTH })

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: { message: 'Balance check failed: HTTP 502', type: 'upstream_error' },
    })
  })

  it('serves the model probe results', async () => {
    const results = { totalMs: 1, results: [{ id: 'claude-sonnet-5', ok: true, status: 200, latencyMs: 5 }] }
    vi.mocked(probeAllModels).mockResolvedValue(results)

    const res = await fetch(`${base()}/junie/test`, { headers: AUTH })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(results)
  })
})
