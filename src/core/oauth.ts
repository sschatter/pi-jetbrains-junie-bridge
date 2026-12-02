/**
 * JetBrains Junie OAuth PKCE flow — platform-agnostic: pure Node plus the
 * two port types below. pi.ts adapts these to pi's OAuth interface.
 */

import { createServer } from 'node:http'
import { randomBytes, createHash } from 'node:crypto'

/** What the login flow needs from its host: show a URL, and a way to abort. */
export type LoginHandle = {
  onAuth(url: string): void
  signal?: AbortSignal
}

/** Token pair the flow produces and refreshes — structurally compatible with
 *  pi's OAuthCredentials (access/refresh/expires). */
export type Credentials = {
  access: string
  refresh: string
  expires: number
}

const OAUTH = {
  tokenEndpoint: 'https://oauth.account.jetbrains.com/oauth2/token',
  loginInitialUrl: 'https://junie.jetbrains.com/cli-auth',
  clientId: 'junie-cli',
  scopes: 'offline_access openid jb-authn-service',
  callbackPortStart: 62345,
  callbackPortEnd: 62364,
}

function generatePKCE() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

type OAuthCallback = { code: string; state: string }

async function startCallbackServer(signal?: AbortSignal) {
  let resolveCallback: (value: OAuthCallback) => void
  let rejectCallback: (reason: unknown) => void
  const callbackPromise = new Promise<OAuthCallback>((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const code = url.searchParams.get('code')
    const reqState = url.searchParams.get('state')
    const error = url.searchParams.get('error') ?? url.searchParams.get('error_description')

    if (error) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<html><body><h1>Authentication Failed</h1><p>You can close this window.</p></body></html>')
      rejectCallback(new Error(`OAuth error: ${error}`))
      return
    }
    if (code && reqState) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(
        '<html><body><h1>Authentication Successful</h1><p>You can close this window and return to Pi.</p></body></html>',
      )
      resolveCallback({ code, state: reqState })
      return
    }
    res.writeHead(404)
    res.end()
  })

  // Respect abort signal
  if (signal) {
    signal.addEventListener(
      'abort',
      () => {
        rejectCallback(new Error('Login aborted'))
        server.close()
      },
      { once: true },
    )
  }

  const port: number = await new Promise((resolve, reject) => {
    let current = OAUTH.callbackPortStart
    const tryPort = () => {
      if (current > OAUTH.callbackPortEnd) {
        reject(
          new Error(`Cannot start OAuth callback server on ports ${OAUTH.callbackPortStart}-${OAUTH.callbackPortEnd}`),
        )
        return
      }
      server.once('error', () => {
        current++
        tryPort()
      })
      server.listen(current, 'localhost', () => resolve(current))
    }
    tryPort()
  })

  return { server, port, waitForCallback: () => callbackPromise }
}

function buildAuthUrl(port: number, codeChallenge: string, authState: string) {
  const redirectUri = `http://localhost:${port}`
  return `${OAUTH.loginInitialUrl}?client_id=${OAUTH.clientId}&scope=${encodeURIComponent(OAUTH.scopes)}&state=${authState}&code_challenge=${codeChallenge}&redirect_uri=${encodeURIComponent(redirectUri)}`
}

type TokenResponse = {
  access_token: string
  refresh_token: string
  expires_in?: number
}

async function exchangeCodeForToken(code: string, codeVerifier: string, redirectUri: string) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    client_id: OAUTH.clientId,
    redirect_uri: redirectUri,
  })
  const res = await fetch(OAUTH.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status} ${await res.text()}`)
  // TODO: verify the response - maybe with zod?
  return (await res.json()) as TokenResponse
}

/**
 * Run the full PKCE login: local callback server, browser authorization,
 * code-for-token exchange.
 */
export async function junieLogin(handle: LoginHandle): Promise<Credentials> {
  const pkce = generatePKCE()
  const authState = randomBytes(16).toString('hex')
  const { server, port, waitForCallback } = await startCallbackServer(handle.signal)
  const redirectUri = `http://localhost:${port}`
  const authUrl = buildAuthUrl(port, pkce.codeChallenge, authState)

  // Tell the host to show the URL and open the browser
  handle.onAuth(authUrl)

  try {
    const callback = await waitForCallback()
    if (callback.state !== authState) throw new Error('OAuth state mismatch')

    const tokenResponse = await exchangeCodeForToken(callback.code, pkce.codeVerifier, redirectUri)

    const expiresIn = tokenResponse.expires_in
    const expiresMs = expiresIn
      ? Date.now() + expiresIn * 1000 - 60 * 1000 // 60s safety margin
      : Date.now() + 3600 * 1000 // fallback 1h

    return {
      access: tokenResponse.access_token,
      refresh: tokenResponse.refresh_token,
      expires: expiresMs,
    }
  } finally {
    server.close()
  }
}

/** Refresh an expired access token with the refresh token. */
export async function junieRefreshToken(credentials: Credentials): Promise<Credentials> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: credentials.refresh,
    client_id: OAUTH.clientId,
  })
  const res = await fetch(OAUTH.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status} ${await res.text()}`)

  // TODO: validate data, maybe with zod?
  const data = (await res.json()) as TokenResponse

  const expiresIn = data.expires_in
  const expiresMs = expiresIn ? Date.now() + expiresIn * 1000 - 60 * 1000 : Date.now() + 3600 * 1000

  return {
    access: data.access_token,
    refresh: data.refresh_token ?? credentials.refresh,
    expires: expiresMs,
  }
}
