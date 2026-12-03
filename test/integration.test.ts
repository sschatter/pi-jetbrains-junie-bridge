/**
 * Integration tests for the /junie command: the real bridge, real stats and
 * real report chain, with MSW answering at the Grazie upstream. Everything
 * else about src/pi.ts is covered by the unit tests next to it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupServer } from 'msw/node'
import { http, HttpResponse, passthrough } from 'msw'
import { createFakeCtx, junieModel, otherModel, startExtension, type Running } from './helpers/fake-pi'
import { AUTH_TEST_ENDPOINT, UPSTREAM_BASE } from '../src/core/grazie-api'

// showOverlay is mocked: it records the LiveReport pi.ts hands it, so the
// tests can watch the placeholder get swapped for the real report. The real
// overlay needs a live TUI; the report object is the interesting contract.
const reportsShown = vi.hoisted(() => [] as Array<{ markdown: string; set(next: string): void }>)
vi.mock('../src/ui/overlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ui/overlay')>()
  return {
    ...actual,
    showOverlay: (_ctx: unknown, report: { markdown: string; set(next: string): void }) => {
      // sync by design: the tests assert on what pi.ts passed, nothing to await
      reportsShown.push(report)
      return Promise.resolve()
    },
  }
})

const upstream = setupServer()

// 100,000 Grazie credits = 1 USD (see stats.ts)
const DOLLAR = 100_000

/** The running extension under test, closed after each test. */
let running: Running | undefined
// one slot per stallFirst call; tests release the stalled requests
let releaseStalled: Array<() => void> = []
// every upstream /auth/test request increments this, so settle() can await them
let upstreamBalanceFetches = 0

beforeAll(() => upstream.listen({ onUnhandledFrame: 'warn' }))
afterAll(() => upstream.close())

beforeEach(() => {
  running = undefined
  releaseStalled = []
  reportsShown.length = 0
})

afterEach(() => {
  running?.close()
  running = undefined
  upstream.resetHandlers()
})

upstream.events.on('request:start', ({ request }) => {
  if (request.url === AUTH_TEST_ENDPOINT) upstreamBalanceFetches++
})

describe('/junie command', () => {
  it('writes the report to stdout when there is no UI', async () => {
    running = await start()
    const writes: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    try {
      respondBalance(DOLLAR)
      const ctx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })
      // modelRegistry is captured on session_start; /junie needs it for auth
      running.fire({ type: 'session_start', reason: 'startup' }, ctx)
      await waitForBalanceToBeFetched()
      const command = running.pi.commands.get('junie')!

      await command.handler(undefined, ctx)

      const out = writes.join('')
      expect(out).toContain('Junie Bridge')
      expect(out).toContain('**Balance:** $1.00 remaining')
      expect(out).toContain('**License type:** `AIP`')
      expect(out).toContain('**Models** (')
    } finally {
      stdoutSpy.mockRestore()
    }
  })

  it('shows a placeholder overlay immediately, then swaps in the real report', async () => {
    running = await start()
    stallFirst(1, DOLLAR)
    // capture modelRegistry without triggering a status fetch: a non-Junie
    // model makes syncStatus return early
    running.fire(
      { type: 'session_start', reason: 'startup' },
      createFakeCtx({ model: otherModel, statuses: running.statuses, apiKey: 'k' }),
    )
    const ctx = createFakeCtx({ model: junieModel, hasUI: true, statuses: running.statuses, apiKey: 'k' })
    const command = running.pi.commands.get('junie')!
    const handling = command.handler(undefined, ctx)

    await vi.waitFor(() => {
      expect(reportsShown.length).toBe(1)
    })
    // placeholder: shown before any network call has answered
    expect(reportsShown[0].markdown).toContain('**Balance:** loading…')

    releaseStalledFetch()
    await handling
    await vi.waitFor(() => {
      // the real report replaced the placeholder via report.set
      expect(reportsShown[0].markdown).toContain('**Balance:** $1.00 remaining')
    })
  })
})

describe('chats reach Grazie through the bridge', () => {
  // The real chain pi client -> bridge -> forwarders -> Grazie. MSW answers
  // at Grazie and records: this is where routing headers, model-id rewrites
  // and payload sanitization are proven end to end.

  /** Start the extension with a captured modelRegistry for the auth flow. */
  async function startWithAuth(): Promise<Running> {
    const r = await start()
    // a non-Junie model captures modelRegistry without a balance fetch
    r.fire(
      { type: 'session_start', reason: 'startup' },
      createFakeCtx({ model: otherModel, statuses: r.statuses, apiKey: 'k' }),
    )
    // the bridge's own localhost traffic must pass through to the real server
    upstream.use(http.all(`http://localhost:${r.bridgePort}/*`, () => passthrough()))
    return r
  }

  /** Post a chat to the bridge like a pi-ai client would. */
  async function chat(r: Running, path: string, body: unknown): Promise<Response> {
    return await fetch(`http://localhost:${r.bridgePort}${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it.each([
    {
      family: 'openai',
      path: '/v1/responses',
      body: { model: 'openai-gpt-6-sol', input: [{ role: 'user', content: 'hi' }], stream: false },
      // the forwarder rewrites dashed ids to their dotted upstream names
      upstreamBody: { model: 'gpt-6-sol', input: [{ role: 'user', content: 'hi' }], stream: false },
      llmModel: 'openai',
    },
    {
      family: 'claude',
      path: '/v1/messages',
      body: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      upstreamBody: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      llmModel: 'anthropic',
    },
  ])(
    'forwards $family chats with auth, routing header and sanitized payload',
    async ({ path, body, upstreamBody, llmModel }) => {
      const r = await startWithAuth()
      const seen: Record<string, unknown> = {}
      upstream.use(
        http.post(`${UPSTREAM_BASE}${path}`, async ({ request }) => {
          seen['authorization'] = request.headers.get('authorization')
          seen['x-llm-model'] = request.headers.get('x-llm-model')
          seen['body'] = await request.json()
          return HttpResponse.json({ ok: true })
        }),
      )

      const res = await chat(r, path, body)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(seen['authorization']).toBe('Bearer k')
      expect(seen['x-llm-model']).toBe(llmModel)
      expect(seen['body']).toEqual(upstreamBody)
    },
  )

  it('forwards google chats on the Vertex-style path with the google header', async () => {
    const r = await startWithAuth()
    const seen: Record<string, unknown> = {}
    const vertexPath =
      '/v1beta1/projects/jetbrains-grazie/locations/global/publishers/google/models/gemini-4-neon:generateContent'
    upstream.use(
      http.post(`${UPSTREAM_BASE}${vertexPath}`, async ({ request }) => {
        seen['authorization'] = request.headers.get('authorization')
        seen['x-llm-model'] = request.headers.get('x-llm-model')
        seen['body'] = await request.json()
        return HttpResponse.json({ candidates: [] })
      }),
    )

    const res = await chat(r, '/google/v1beta/models/gemini-4-neon:generateContent', { contents: [] })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ candidates: [] })
    expect(seen['authorization']).toBe('Bearer k')
    expect(seen['x-llm-model']).toBe('google')
    expect(seen['body']).toEqual({ contents: [] })
  })

  it('pipes streamed responses through as SSE', async () => {
    const r = await startWithAuth()
    const chunks = ['data: {"a":1}\n\n', 'data: {"a":2}\n\n']
    upstream.use(
      http.post(
        `${UPSTREAM_BASE}/v1/responses`,
        () => new HttpResponse(chunks.join(''), { headers: { 'Content-Type': 'text/event-stream' } }),
      ),
    )

    const res = await chat(r, '/v1/responses', { model: 'openai-gpt-6-sol', input: [], stream: true })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await res.text()).toBe(chunks.join(''))
  })
})

async function start(): Promise<Running> {
  running = await startExtension()
  return running
}

/** Resolve when one more upstream /auth/test request has been answered. */
async function waitForBalanceToBeFetched(): Promise<void> {
  const seen = upstreamBalanceFetches
  await vi.waitFor(() => expect(upstreamBalanceFetches).toBeGreaterThan(seen))
  // the fetch has been answered; give the sync continuation a tick to run
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Serve Grazie /auth/test with the given remaining credits. */
function respondBalance(credits: number): void {
  serveUpstream(() => HttpResponse.json({ balanceLeft: credits, balanceUnit: 'CREDITS', licenseType: 'AIP' }))
}

/** Like respondBalance, but the first n requests stall until released. */
function stallFirst(n: number, credits: number): void {
  let stalledLeft = n
  const released = new Promise<void>((resolve) => {
    releaseStalled.push(resolve)
  })
  serveUpstream(async () => {
    if (stalledLeft > 0) {
      stalledLeft--
      await released
    }
    return HttpResponse.json({ balanceLeft: credits, balanceUnit: 'CREDITS', licenseType: 'AIP' })
  })
}

/** Release one request stalled by stallFirst(). */
function releaseStalledFetch(): void {
  releaseStalled.pop()!()
}

function serveUpstream(respond: () => Response | Promise<Response>): void {
  upstream.resetHandlers()
  // MSW intercepts localhost too: the bridge itself must stay reachable
  upstream.use(http.all(`http://localhost:${running!.bridgePort}/*`, () => passthrough()))
  upstream.use(http.get(AUTH_TEST_ENDPOINT, () => respond()))
}
