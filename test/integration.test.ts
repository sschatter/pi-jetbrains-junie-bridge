/**
 * Semi-integrated tests for src/pi.ts: real bridge server, real routing and
 * real command logic; the Grazie upstream is intercepted by MSW. The overlay's
 * showOverlay is mocked to capture the LiveReport.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupServer } from 'msw/node'
import { bypass, http, HttpResponse, passthrough } from 'msw'
import { createFakeCtx, type Running, startExtension } from './fake-pi'
import { AUTH_TEST_ENDPOINT } from '../src/core/grazie-api'
import type { LoginHandle } from '../src/core/oauth'

// junieLogin/junieRefreshToken are mocked with recorders: the PKCE flow is
// covered end-to-end in core/oauth.test.ts; what pi.ts owns is the mapping
// between pi's OAuth callbacks and the agnostic LoginHandle.
const oauthCalls = vi.hoisted(() => ({
  logins: [] as Array<{ handle: LoginHandle }>,
  refreshes: [] as Array<{ access: string; refresh: string }>,
}))
vi.mock('../src/core/oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/oauth')>()
  return {
    ...actual,
    junieLogin: (handle: LoginHandle) => {
      // recorders are sync by design; the flow itself is tested in core/oauth.test.ts
      oauthCalls.logins.push({ handle })
      return Promise.resolve({ access: 'access-2', refresh: 'refresh-2', expires: 1 })
    },
    junieRefreshToken: (cred: { access: string; refresh: string }) => {
      oauthCalls.refreshes.push({ access: cred.access, refresh: cred.refresh })
      return Promise.resolve({ access: 'access-3', refresh: 'refresh-3', expires: 2 })
    },
  }
})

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
  oauthCalls.logins = []
  oauthCalls.refreshes = []
})

afterEach(() => {
  running?.close()
  running = undefined
  upstream.resetHandlers()
})

const junieModel = { provider: 'junie', id: 'claude-sonnet-5' }
const otherModel = { provider: 'anthropic', id: 'claude-sonnet-5' }

upstream.events.on('request:start', ({ request }) => {
  if (request.url === AUTH_TEST_ENDPOINT) upstreamBalanceFetches++
})

describe('provider registration', () => {
  it('registers the junie provider with all four families on the live bridge port', async () => {
    const asRegisteredModels = (provider: { models?: unknown }) =>
      provider.models as Array<{ id: string; baseUrl?: string }>

    const r = await start()

    const provider = r.pi.providers.get('junie')!
    expect(provider.name).toBe('JetBrains Junie')
    const models = asRegisteredModels(provider)
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      expect(m.baseUrl).toContain(`:${r.bridgePort}`)
    }
    const ids = models.map((m) => m.id)
    expect(ids).toContain('claude-sonnet-5')
    expect(ids).toContain('openai-gpt-6-sol')
    expect(ids).toContain('grok-4-6')
    expect(ids).toContain('gemini-4-neon')
  })

  it('adapts OAuth: pi callbacks map to the login handle, credentials pass through', async () => {
    const r = await start()
    const oauth = r.pi.providers.get('junie')!.oauth as unknown as {
      name: string
      getApiKey: (cred: { access: string }) => string
      login: (callbacks: {
        onAuth: (info: { url: string }) => void
        signal?: AbortSignal
      }) => Promise<{ access: string; refresh: string }>
      refreshToken: (
        cred: { access: string; refresh: string },
        signal: AbortSignal,
      ) => Promise<{ access: string; refresh: string }>
    }

    expect(oauth.name).toBe('JetBrains Junie')
    expect(oauth.getApiKey({ access: 'the-access-token' })).toBe('the-access-token')

    // login: the adapter wraps onAuth as the raw-URL handle and forwards the signal
    const seenAuthUrls: string[] = []
    const ac = new AbortController()
    const creds = await oauth.login({
      onAuth: (info) => {
        seenAuthUrls.push(info.url)
      },
      signal: ac.signal,
    })

    expect(creds.access).toBe('access-2')
    expect(oauthCalls.logins).toHaveLength(1)
    const handle = oauthCalls.logins[0].handle
    handle.onAuth('https://auth.example/')
    // onAuth received the raw URL back, wrapped in pi's OAuthAuthInfo shape
    expect(seenAuthUrls).toEqual(['https://auth.example/'])
    expect(handle.signal).toBe(ac.signal)

    // refreshToken: the adapter passes credentials through untouched
    const refreshed = await oauth.refreshToken(creds, ac.signal)

    expect(refreshed.access).toBe('access-3')
    expect(oauthCalls.refreshes).toEqual([{ access: 'access-2', refresh: 'refresh-2' }])
  })
})

describe('status line', () => {
  it('shows a formatted balance on session_start with a Junie model', async () => {
    const r = await start()
    respondBalance(DOLLAR)
    const ctx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })

    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, ctx)
    await waitForBalanceToBeFetched()

    expect(r.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')
  })

  it('clears the sticky status when the model switches away from Junie', async () => {
    const r = await start()
    respondBalance(DOLLAR)
    const junieCtx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })
    const otherCtx = createFakeCtx({ model: otherModel, statuses: r.statuses })

    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, junieCtx)
    await waitForBalanceToBeFetched()
    expect(r.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')

    r.fireSync('model_select', { type: 'model_select', model: otherModel }, otherCtx)

    expect(r.statuses.get('junie')).toBeUndefined()
  })

  it('tracks the per-session delta and resets it when a new session starts', async () => {
    const r = await start()
    respondBalance(DOLLAR)
    const ctx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })

    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, ctx)
    await waitForBalanceToBeFetched()

    respondBalance(DOLLAR - 20_000)
    r.fireSync('turn_end', { type: 'turn_end' }, ctx)
    await waitForBalanceToBeFetched()
    expect(r.statuses.get('junie')).toBe('Junie: $0.80 left · −$0.20 this session')

    // a brand-new session forgets the old baseline
    r.fireSync('session_start', { type: 'session_start', reason: 'new' }, ctx)
    await waitForBalanceToBeFetched()
    expect(r.statuses.get('junie')).toBe('Junie: $0.80 left · −$0.00 this session')
  })

  it('drops superseded fetches: only the latest syncStatus result lands', async () => {
    const r = await start()
    stallFirst(1, DOLLAR)
    const ctx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })

    // first sync stalls; second resolves and must own the status line
    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, ctx)
    r.fireSync('turn_end', { type: 'turn_end' }, ctx)
    await waitForBalanceToBeFetched()

    expect(r.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')

    // the stalled first fetch finishes late: it must not overwrite anything
    releaseStalledFetch()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(r.statuses.get('junie')).toBe('Junie: $1.00 left · −$0.00 this session')
  })

  it('leaves the status untouched when the balance fetch fails', async () => {
    const r = await start()
    respondBalance(DOLLAR)
    const ctx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })

    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, ctx)
    await waitForBalanceToBeFetched()
    const before = r.statuses.get('junie')

    respondBalanceError(403, 'no active licence')
    r.fireSync('turn_end', { type: 'turn_end' }, ctx)
    await waitForBalanceToBeFetched()

    expect(r.statuses.get('junie')).toBe(before)
  })

  it('swallows a stale context throwing on setStatus', async () => {
    const r = await start()
    respondBalance(DOLLAR)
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
    r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, throwingCtx)
    await waitForBalanceToBeFetched()
  })
})

describe('/junie command', () => {
  it('writes the report to stdout when there is no UI', async () => {
    const r = await start()
    const writes: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    try {
      respondBalance(DOLLAR)
      const ctx = createFakeCtx({ model: junieModel, statuses: r.statuses, apiKey: 'k' })
      // modelRegistry is captured on session_start; /junie needs it for auth
      r.fireSync('session_start', { type: 'session_start', reason: 'startup' }, ctx)
      await waitForBalanceToBeFetched()
      const command = r.pi.commands.get('junie')!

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
    const r = await start()
    stallFirst(1, DOLLAR)
    // capture modelRegistry without triggering a status fetch: a non-Junie
    // model makes syncStatus return early
    r.fireSync(
      'session_start',
      { type: 'session_start', reason: 'startup' },
      createFakeCtx({ model: otherModel, statuses: r.statuses, apiKey: 'k' }),
    )
    const ctx = createFakeCtx({ model: junieModel, hasUI: true, statuses: r.statuses, apiKey: 'k' })
    const command = r.pi.commands.get('junie')!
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

describe('shutdown', () => {
  it('closes the bridge on session_shutdown', async () => {
    const r = await start()
    // refused connections count as closed; a fresh connection each time
    // avoids keep-alive reusing a socket from before the close
    const alive = async () => {
      try {
        return (await fetch(bypass(`http://localhost:${r.bridgePort}/`))).ok
      } catch {
        return false
      }
    }

    expect(await alive()).toBe(true)

    r.close()
    await vi.waitFor(async () => {
      expect(await alive()).toBe(false)
    })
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

/** Fail Grazie /auth/test with the given status and message. */
function respondBalanceError(status: number, message: string): void {
  serveUpstream(() => HttpResponse.json({ message }, { status }))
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
  upstream.use(http.get(`http://localhost:${running!.bridgePort}/*`, () => passthrough()))
  upstream.use(http.get(AUTH_TEST_ENDPOINT, () => respond()))
}
