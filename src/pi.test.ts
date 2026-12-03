/**
 * Unit tests for src/pi.ts, the pi adapter. Everything around pi.ts is a
 * test double: the bridge is mocked with a fixed port and MSW answering as
 * the bridge, stats and OAuth are vi.mocked. Their behaviour is covered in
 * core; what pi.ts owns is the glue. The real chain lives in
 * test/integration.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import type { TurnEndEvent } from '@earendil-works/pi-coding-agent'
import { buildReportFor, fetchBalance, type Bridge } from './core/stats'
import { showOverlay } from './ui/overlay'
import type { JunieOAuth } from './pi'
import { createFakeCtx, junieModel, otherModel, startExtension, type Running } from '../test/fake-pi'

// The bridge is faked: fixed port, a recorded close spy, and MSW answering
// its routes. The real bridge is covered in core/server.test.ts and the
// integration file.
const BRIDGE_PORT = 4711
const bridge = `http://localhost:${BRIDGE_PORT}`
const bridgeCloses = vi.hoisted(() => [] as Array<() => void>)
vi.mock('./core/server', async (importOriginal) => {
  // models.ts imports GOOGLE_ROUTES_PREFIX from here; everything else stays real
  const actual = await importOriginal<typeof import('./core/server')>()
  return {
    ...actual,
    startServer: vi.fn(() => {
      const close = vi.fn()
      bridgeCloses.push(close)
      return Promise.resolve({ server: { close }, port: BRIDGE_PORT })
    }),
  }
})

// Stats and OAuth are vi.mocked: their behaviour is covered in core tests;
// what pi.ts owns is the glue around them.
vi.mock('./core/stats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./core/stats')>()
  return {
    ...actual,
    fetchBalance: vi.fn(() =>
      Promise.resolve({ ok: true as const, value: { balanceLeft: 100_000, balanceUnit: 'CREDITS' } }),
    ),
    buildReportFor: vi.fn(async () => 'report-markdown'),
  }
})

vi.mock('./ui/overlay', () => ({
  createLiveReport: (initial: string) => ({
    markdown: initial,
    set: vi.fn(),
    bind: vi.fn(),
  }),
  showOverlay: vi.fn(async () => {}),
}))

vi.mock('./core/oauth', () => ({
  junieLogin: vi.fn(() => Promise.resolve({ access: 'access-2', refresh: 'refresh-2', expires: 1 })),
  junieRefreshToken: vi.fn((cred: { access: string }) =>
    Promise.resolve({ access: `refreshed-${cred.access}`, refresh: 'refresh-2', expires: 2 }),
  ),
}))

const upstream = setupServer()

beforeAll(() => upstream.listen({ onUnhandledFrame: 'warn' }))
afterAll(() => upstream.close())

// 100,000 Grazie credits = 1 USD (see stats.ts)
const DOLLAR = 100_000

/** The running extension under test, closed after each test. */
let running: Running | undefined

beforeEach(() => {
  running = undefined
  vi.mocked(fetchBalance).mockClear()
  bridgeCloses.length = 0
})

afterEach(() => {
  running?.close()
  running = undefined
  upstream.resetHandlers()
})

/** A minimal TurnEndEvent: pi.ts only reads the type tag. */
const turnEnd = {
  type: 'turn_end',
  turnIndex: 0,
  message: {} as never,
  toolResults: [],
  messageEntryId: '',
  toolResultEntryIds: [],
  entries: [],
  continue: false,
  context: {} as never,
  outcome: 'completed',
} as TurnEndEvent

/** A minimal ModelSelectEvent model. */
const asModel = (m: { provider: string; id: string }) => m as never

/** Serve the next balance fetches, in call order. */
function balanceAnswers(...results: Array<{ ok: true; credits: number } | { ok: false; error: string }>): void {
  const queue = results.map((r) =>
    r.ok
      ? ({ ok: true, value: { balanceLeft: r.credits, balanceUnit: 'CREDITS' } } as const)
      : ({ ok: false, error: r.error } as const),
  )
  vi.mocked(fetchBalance).mockImplementation(() => Promise.resolve(queue.shift()!))
}

describe('provider registration', () => {
  it('registers the junie provider with all four families on the bridge port', async () => {
    running = await startExtension()
    const provider = running.pi.providers.get('junie')!
    const models = provider.models as Array<{ id: string; baseUrl?: string }>

    expect(provider.name).toBe('JetBrains Junie')
    expect(models.length).toBeGreaterThan(0)
    // every model points at the bridge pi.ts started
    for (const m of models) {
      expect(m.baseUrl).toContain(`:${BRIDGE_PORT}`)
    }
    const ids = models.map((m) => m.id)
    expect(ids).toContain('claude-sonnet-5')
    expect(ids).toContain('openai-gpt-6-sol')
    expect(ids).toContain('grok-4-6')
    expect(ids).toContain('gemini-4-neon')
  })

  it('adapts OAuth: pi callbacks map to the login handle, credentials pass through', async () => {
    const { junieLogin, junieRefreshToken } = await import('./core/oauth')
    running = await startExtension()
    const oauth = running.pi.providers.get('junie')!.oauth as JunieOAuth

    expect(oauth.name).toBe('JetBrains Junie')
    expect(oauth.getApiKey({ access: 'the-access-token', refresh: 'r', expires: 0 })).toBe('the-access-token')

    // login: the adapter wraps onAuth as the raw-URL handle and forwards the signal
    const seenAuthUrls: string[] = []
    const ac = new AbortController()
    const creds = await oauth.login({
      onAuth: (info) => {
        seenAuthUrls.push(info.url)
      },
      onDeviceCode: () => {},
      onPrompt: () => Promise.resolve(''),
      onSelect: () => Promise.resolve(undefined),
      signal: ac.signal,
    })

    expect(creds.access).toBe('access-2')
    expect(vi.mocked(junieLogin)).toHaveBeenCalledTimes(1)
    const [handle] = vi.mocked(junieLogin).mock.calls[0]
    handle.onAuth('https://auth.example/')
    // onAuth received the raw URL back, wrapped in pi's OAuthAuthInfo shape
    expect(seenAuthUrls).toEqual(['https://auth.example/'])
    expect(handle.signal).toBe(ac.signal)

    // refreshToken: the adapter passes credentials through untouched
    const refreshed = await oauth.refreshToken(creds, ac.signal)

    expect(refreshed.access).toBe('refreshed-access-2')
    expect(vi.mocked(junieRefreshToken)).toHaveBeenCalledWith(creds, ac.signal)
  })
})

describe('status line', () => {
  it('shows a formatted balance on session_start with a Junie model', async () => {
    running = await startExtension()
    balanceAnswers({ ok: true, credits: DOLLAR })
    const ctx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })

    running.fire({ type: 'session_start', reason: 'startup' }, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBeDefined())

    expect(running.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')
  })

  it('clears the sticky status when the model switches away from Junie', async () => {
    running = await startExtension()
    balanceAnswers({ ok: true, credits: DOLLAR })
    const junieCtx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })
    const otherCtx = createFakeCtx({ model: otherModel, statuses: running.statuses })

    running.fire({ type: 'session_start', reason: 'startup' }, junieCtx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBeDefined())
    expect(running.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')

    // no fetch, synchronous clear
    running.fire(
      { type: 'model_select', model: asModel(otherModel), previousModel: asModel(junieModel), source: 'set' },
      otherCtx,
    )

    expect(running.statuses.get('junie')).toBeUndefined()
  })

  it('tracks the per-session delta and resets it when a new session starts', async () => {
    running = await startExtension()
    balanceAnswers(
      { ok: true, credits: DOLLAR },
      { ok: true, credits: DOLLAR - 20_000 },
      { ok: true, credits: DOLLAR - 20_000 },
    )
    const ctx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })

    running.fire({ type: 'session_start', reason: 'startup' }, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session'))

    running.fire(turnEnd, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBe('Junie: $0.80 left · −$0.20 this session'))

    // a brand-new session forgets the old baseline
    running.fire({ type: 'session_start', reason: 'new' }, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBe('Junie: $0.80 left · −$0.00 this session'))
  })

  it('drops superseded fetches: only the latest syncStatus result lands', async () => {
    running = await startExtension()
    // first fetch hangs, second answers: the late first must not land
    const releaseFirst = vi.mocked(fetchBalance).mockImplementationOnce(() => new Promise(() => {}))
    balanceAnswers({ ok: true, credits: DOLLAR })
    const ctx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })

    running.fire({ type: 'session_start', reason: 'startup' }, ctx)
    running.fire(turnEnd, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session'))

    // never-resolving is fine: the point is it cannot land after the second
    void releaseFirst
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(running.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')
  })

  it('leaves the status untouched when the balance fetch fails', async () => {
    running = await startExtension()
    balanceAnswers({ ok: true, credits: DOLLAR }, { ok: false, error: 'no active licence' })
    const ctx = createFakeCtx({ model: junieModel, statuses: running.statuses, apiKey: 'k' })

    running.fire({ type: 'session_start', reason: 'startup' }, ctx)
    await vi.waitFor(() => expect(running!.statuses.get('junie')).toBeDefined())
    const before = running.statuses.get('junie')

    running.fire(turnEnd, ctx)
    await vi.waitFor(() => expect(vi.mocked(fetchBalance)).toHaveBeenCalledTimes(2))

    expect(running.statuses.get('junie')).toBe(before)
  })

  it('swallows a stale context throwing on setStatus', async () => {
    running = await startExtension()
    balanceAnswers({ ok: true, credits: DOLLAR })
    const throwingCtx = createFakeCtx({
      model: junieModel,
      apiKey: 'k',
      ui: {
        setStatus: () => {
          throw new Error('stale context')
        },
      },
    })

    // fire-and-forget sync must not let the throw escape
    running.fire({ type: 'session_start', reason: 'startup' }, throwingCtx)
    await vi.waitFor(() => expect(vi.mocked(fetchBalance)).toHaveBeenCalledTimes(1))
  })
})

describe('the registered models point at a fetchable bridge', () => {
  // The contract pi.ts offers pi: models whose baseUrl+api a pi-ai client
  // can fetch. MSW stands in for the bridge and records what arrives: the
  // registered baseUrls must resolve to the bridge's chat routes.

  /** The registered model config for an id; baseUrl included. */
  function registeredModel(r: Running, id: string): { id: string; baseUrl?: string } {
    const models = r.pi.providers.get('junie')!.models as Array<{ id: string; baseUrl?: string }>
    return models.find((m) => m.id === id)!
  }

  /** Answer a bridge chat route, recording method, auth and body. */
  function bridgeAnswers(fullPath: string, response: () => HttpResponse<Record<string, unknown>>) {
    const seen: Record<string, unknown> = {}
    upstream.use(
      http.all(`${bridge}${fullPath}`, async ({ request }) => {
        seen['method'] = request.method
        seen['authorization'] = request.headers.get('authorization')
        seen['body'] = request.headers.get('content-type')?.includes('json') ? await request.json() : undefined
        return response()
      }),
    )
    return seen
  }

  it.each([
    {
      family: 'openai',
      modelId: 'openai-gpt-6-sol',
      // pi-ai's openai-responses client posts to {baseUrl}/responses, where
      // the registered baseUrl already ends in /v1
      route: '/responses',
      fullPath: '/v1/responses',
      body: { model: 'openai-gpt-6-sol', input: [{ role: 'user', content: 'hi' }] },
    },
    {
      family: 'claude',
      modelId: 'claude-sonnet-5',
      // pi-ai's anthropic-messages client posts to {baseUrl}/v1/messages
      route: '/v1/messages',
      fullPath: '/v1/messages',
      body: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }] },
    },
    {
      family: 'google',
      modelId: 'gemini-4-neon',
      // pi-ai's @google/genai client posts to {baseUrl}/models/<id>:generateContent
      route: '/models/gemini-4-neon:generateContent',
      fullPath: '/google/v1beta/models/gemini-4-neon:generateContent',
      body: { contents: [] },
    },
  ])('a $family chat on the registered baseUrl reaches the bridge', async ({ modelId, route, fullPath, body }) => {
    running = await startExtension()
    const model = registeredModel(running, modelId)
    const seen = bridgeAnswers(fullPath, () => HttpResponse.json({ ok: true }))

    const res = await fetch(`${model.baseUrl}${route}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    // what a pi-ai client sent arrived at the bridge as a chat request
    expect(seen['method']).toBe('POST')
    expect(seen['authorization']).toBe('Bearer k')
    expect(seen['body']).toEqual(body)
  })
})

describe('shutdown', () => {
  it('closes the bridge on session_shutdown', async () => {
    running = await startExtension()
    const [close] = bridgeCloses

    expect(close).not.toHaveBeenCalled()

    running.close()

    expect(close).toHaveBeenCalledTimes(1)
  })
})
