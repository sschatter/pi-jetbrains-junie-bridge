import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setupServer } from 'msw/node'
import { bypass, http, HttpResponse } from 'msw'
import { createHash } from 'node:crypto'
import { type Credentials, junieLogin, junieRefreshToken, type LoginHandle } from './oauth'
import { createServer, type Server } from 'node:http'

const TOKEN_ENDPOINT = 'https://oauth.account.jetbrains.com/oauth2/token'

const server = setupServer()

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe('junieLogin', () => {
  it('completes the PKCE flow: callback, state check, token exchange', async () => {
    const { seen, handle } = captureAuthUrl()
    let exchanged: URLSearchParams | undefined
    const accessToken = 'access-1'
    const refreshToken = 'refresh-1'
    server.use(
      http.post(TOKEN_ENDPOINT, async ({ request }) => {
        exchanged = new URLSearchParams(await request.text())
        return HttpResponse.json({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 })
      }),
    )

    const login = junieLogin(handle)
    const authUrl = new URL(await awaitAuthUrl(seen))
    await submitSuccessfulCallback(authUrl.href, 'auth-code-1', authUrl.searchParams.get('state')!)
    const creds = await login

    // the host got an auth URL pointing at JetBrains with PKCE and state
    expect(authUrl.origin + authUrl.pathname).toBe('https://junie.jetbrains.com/cli-auth')
    expect(authUrl.searchParams.get('client_id')).toBe('junie-cli')
    expect(authUrl.searchParams.get('scope')).toBe('offline_access openid jb-authn-service')
    expect(authUrl.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(authUrl.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+$/)
    // the credentials come from the token exchange
    expect(creds).toEqual({
      access: accessToken,
      refresh: refreshToken,
      expires: anyNumber(),
    })
    // the exchange carried the callback code and a matching PKCE verifier
    expect(exchanged!.get('grant_type')).toBe('authorization_code')
    expect(exchanged!.get('code')).toBe('auth-code-1')
    expect(exchanged!.get('client_id')).toBe('junie-cli')
    const verifier = exchanged!.get('code_verifier')!
    const challenge = authUrl.searchParams.get('code_challenge')!
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge)
  })

  it('rejects a callback whose state does not match', async () => {
    const { seen, handle } = captureAuthUrl()
    server.use(http.post(TOKEN_ENDPOINT, () => HttpResponse.json({ access_token: 'x', refresh_token: 'y' })))

    const login = junieLogin(handle)
    const authUrl = new URL(await awaitAuthUrl(seen))
    // attach the rejection handler before triggering the failure
    const rejected = expect(login).rejects.toThrow('OAuth state mismatch')
    await submitSuccessfulCallback(authUrl.href, 'auth-code-1', 'forged-state')

    await rejected
  })

  it('rejects when the callback carries an error parameter', async () => {
    const { seen, handle } = captureAuthUrl()

    const login = junieLogin(handle)
    const authUrl = new URL(await awaitAuthUrl(seen))
    // attach the rejection handler before triggering the failure
    const rejected = expect(login).rejects.toThrow('OAuth error: access_denied')

    const res = await submitAnyCallback(authUrl.href, '/?error=access_denied&error_description=user+said+no')

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Authentication Failed')
    await rejected
  })

  it('answers unrelated callback paths with 404 and keeps waiting', async () => {
    const { seen, handle } = captureAuthUrl()
    const ac = new AbortController()

    const login = junieLogin({ ...handle, signal: ac.signal })
    const authUrl = new URL(await awaitAuthUrl(seen))

    const res = await submitAnyCallback(authUrl.href, '/favicon.ico')

    expect(res.status).toBe(404)

    // the login is still pending after the stray request: abort to clean up
    ac.abort()
    await expect(login).rejects.toThrow('Login aborted')
  })

  it('aborts when the host cancels the login', async () => {
    const { seen, handle } = captureAuthUrl()
    const ac = new AbortController()

    const login = junieLogin({ ...handle, signal: ac.signal })
    await awaitAuthUrl(seen)
    ac.abort()

    await expect(login).rejects.toThrow('Login aborted')
  })

  it('fails the token exchange when upstream rejects the code', async () => {
    const { seen, handle } = captureAuthUrl()
    server.use(http.post(TOKEN_ENDPOINT, () => HttpResponse.text('invalid_grant', { status: 400 })))

    const login = junieLogin(handle)
    const authUrl = new URL(await awaitAuthUrl(seen))
    // attach the rejection handler before triggering the failure
    const rejected = expect(login).rejects.toThrow('Token exchange failed: 400')

    await submitSuccessfulCallback(authUrl.href, 'expired-code', authUrl.searchParams.get('state')!)

    await rejected
  })
})

describe('callback port allocation', () => {
  // The callback server must listen on the fixed Junie port range 62345-62364.
  // These tests occupy ports on the real stack; they assume the range is
  // otherwise free, which holds within a single test worker.

  let occupied: Server[] = []

  afterEach(() => {
    for (const s of occupied) s.close()
    occupied = []
  })

  it('skips a busy port and listens on the next one', async () => {
    await occupyPorts([62345, 62346])
    const { seen, handle } = captureAuthUrl()
    const ac = new AbortController()

    const login = junieLogin({ ...handle, signal: ac.signal })
    const authUrl = new URL(await awaitAuthUrl(seen))

    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://localhost:62347')

    ac.abort()
    await expect(login).rejects.toThrow('Login aborted')
  })

  it('rejects when the entire port range is busy', async () => {
    const ports = Array.from({ length: 20 }, (_, i) => 62345 + i)
    await occupyPorts(ports)
    const ac = new AbortController()
    // clean end instead of a hang in case our assumption does not match
    setTimeout(() => ac.abort(), 1000)

    const { handle } = captureAuthUrl()

    await expect(junieLogin({ ...handle, signal: ac.signal })).rejects.toThrow(
      'Cannot start OAuth callback server on ports 62345-62364',
    )
  })

  /** Occupy the given ports so no listener can bind them. */
  async function occupyPorts(ports: number[]): Promise<void> {
    await Promise.all(
      ports.map(
        (port) =>
          new Promise<void>((resolve, reject) => {
            const s = createServer()
            s.once('error', reject)
            s.listen(port, 'localhost', () => {
              occupied.push(s)
              resolve()
            })
          }),
      ),
    )
  }
})

describe('junieRefreshToken', () => {
  const expired: Credentials = { access: 'old-access', refresh: 'stored-refresh', expires: 1 }

  it('exchanges the refresh token for a new credential pair', async () => {
    let sent: URLSearchParams | undefined
    server.use(
      http.post(TOKEN_ENDPOINT, async ({ request }) => {
        sent = new URLSearchParams(await request.text())
        return HttpResponse.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 })
      }),
    )

    const creds = await junieRefreshToken(expired)

    expect(creds.access).toBe('new-access')
    expect(creds.refresh).toBe('new-refresh')
    expect(creds.expires).toBeGreaterThan(Date.now())
    expect(sent!.get('grant_type')).toBe('refresh_token')
    expect(sent!.get('refresh_token')).toBe('stored-refresh')
    expect(sent!.get('client_id')).toBe('junie-cli')
  })

  it('keeps the stored refresh token when upstream omits it', async () => {
    server.use(http.post(TOKEN_ENDPOINT, () => HttpResponse.json({ access_token: 'new-access', expires_in: 3600 })))

    const creds = await junieRefreshToken(expired)

    expect(creds.access).toBe('new-access')
    expect(creds.refresh).toBe('stored-refresh')
    expect(creds.expires).toBeGreaterThan(Date.now())
  })

  it('rejects a token response without expires_in', async () => {
    server.use(
      http.post(TOKEN_ENDPOINT, () => HttpResponse.json({ access_token: 'new-access', refresh_token: 'new-refresh' })),
    )

    await expect(junieRefreshToken(expired)).rejects.toThrow(/^Malformed token response:/)
  })

  it('throws with the upstream detail on failure', async () => {
    server.use(http.post(TOKEN_ENDPOINT, () => HttpResponse.text('token revoked', { status: 401 })))

    const call = junieRefreshToken(expired)

    await expect(call).rejects.toThrow('Token refresh failed: 401')
  })
})

/** A LoginHandle that captures the auth URL instead of opening a browser. */
function captureAuthUrl(): { seen: { url?: string }; handle: LoginHandle } {
  const seen: { url?: string } = {}
  const handle: LoginHandle = {
    onAuth: (url) => {
      seen.url = url
    },
  }
  return { seen, handle }
}

const anyNumber = (): number => expect.any(Number) as number

/** Wait until the host saw the auth URL (onAuth fires once the callback
 *  server is listening, which happens after junieLogin's first awaits). */
async function awaitAuthUrl(seen: { url?: string }): Promise<string> {
  const deadline = Date.now() + 2000
  while (seen.url === undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5))
  }
  if (seen.url === undefined) throw new Error('onAuth was never called')
  return seen.url
}

/** Submit a callback request to the server junieLogin started, as the
 *  browser would; the response is the caller's to assert on.
 *  `bypass` lets the request escape msw's interception (it patches every
 *  fetch in the process); without it, msw would reject the request as
 *  unhandled because localhost has no registered handler. */
async function submitAnyCallback(authUrl: string, path: string): Promise<Response> {
  const redirectUri = new URL(authUrl).searchParams.get('redirect_uri')

  return fetch(bypass(`${redirectUri}${path}`), { redirect: 'manual' })
}

/** Submit the callback with code+state and expect the success page. */
async function submitSuccessfulCallback(authUrl: string, code: string, state: string) {
  const res = await submitAnyCallback(authUrl, `/?code=${code}&state=${state}`)

  expect(res.status).toBe(200)
  expect(await res.text()).toContain('Authentication Successful')
}
