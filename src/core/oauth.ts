/** JetBrains Junie PKCE flow: pi-agnostic; pi.ts adapts the two port types. */

import { createServer } from 'node:http'
import { randomBytes, createHash } from 'node:crypto'
import { z } from 'zod'

const tokenFields = {
  access_token: z.string(),
  expires_in: z.number(),
}

const issuedTokenSchema = z.object({
  ...tokenFields,
  refresh_token: z.string(),
})

const refreshedTokenSchema = z.object({
  ...tokenFields,
  refresh_token: z.string().optional(),
})

/** What the login flow needs from its host: show a URL, and a way to abort. */
export type LoginHandle = {
  onAuth(url: string): void
  signal?: AbortSignal
}

/** Token pair the flow produces and refreshes; structurally compatible with
 *  pi's OAuthCredentials (access/refresh/expires). */
export type Credentials = {
  access: string
  refresh: string
  expires: number
}

/** Full PKCE login: callback server, browser authorization, token exchange. */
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

    return {
      access: tokenResponse.access_token,
      refresh: tokenResponse.refresh_token,
      expires: expiresAt(tokenResponse.expires_in),
    }
  } finally {
    server.close()
  }
}

/** Refresh an expired access token. */
export async function junieRefreshToken(credentials: Credentials, signal?: AbortSignal): Promise<Credentials> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: credentials.refresh,
    client_id: OAUTH.clientId,
  })
  const res = await fetch(OAUTH.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal,
  })
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status} ${await res.text()}`)

  const data = readToken(await res.json(), refreshedTokenSchema)

  return {
    access: data.access_token,
    refresh: data.refresh_token ?? credentials.refresh,
    expires: expiresAt(data.expires_in),
  }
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

  // Port probing re-listens on each EADDRINUSE; every listen() attaches an
  // internal once('listening') listener, so the 20-port range can legitimately
  // exceed Node's default 10-listener warning.
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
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

  server.setMaxListeners(OAUTH.callbackPortEnd - OAUTH.callbackPortStart + 2)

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
    // one error handler for all attempts: each listen() failure bumps the
    // port and retries, so no listener accumulates per attempt
    server.on('error', () => {
      current++
      tryPort()
    })
    const tryPort = () => {
      if (current > OAUTH.callbackPortEnd) {
        // free the server: allocation failed, nobody else will close it
        server.close()
        reject(
          new Error(`Cannot start OAuth callback server on ports ${OAUTH.callbackPortStart}-${OAUTH.callbackPortEnd}`),
        )
        return
      }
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
  return readToken(await res.json(), issuedTokenSchema)
}

function readToken<T>(data: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new Error(`Malformed token response:\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}

function expiresAt(expiresIn: number): number {
  return Date.now() + expiresIn * 1000 - 60 * 1000
}
