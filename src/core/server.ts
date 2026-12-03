/** The proxy's HTTP surface; Grazie knowledge lives in grazie-api.ts. */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { ReadableStreamDefaultReader } from 'node:stream/web'
import { KNOWN_GRAZIE_MODELS } from './models'
import {
  extractErrorMessage,
  fetchAuthTest,
  forwardAnthropic,
  forwardGoogle,
  forwardResponses,
  FreeGoogleApiRejectedError,
  probeAllModels,
  UnsupportedModelError,
  type ModelPayload,
} from './grazie-api'

export const GOOGLE_ROUTES_PREFIX = '/google/v1beta'

export async function startServer() {
  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      handleCors(res)
      return
    }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname

    if (req.method === 'POST' && path === `/v1/responses`) {
      await handleResponses(req, res)
    } else if (req.method === 'POST' && path === '/v1/messages') {
      await handleMessages(req, res)
    } else if (req.method === 'POST' && path.startsWith(GOOGLE_ROUTES_PREFIX)) {
      await handleGoogle(req, res, url)
    } else if (req.method === 'GET' && path === `/v1/models`) {
      // OpenAI-style discovery route — pi-ai's OpenAI clients and the /junie
      // report both fetch {baseUrl}/models.
      handleModels(req, res)
    } else if (req.method === 'GET' && path === '/junie/balance') {
      await handleBalance(req, res)
    } else if (req.method === 'GET' && path === '/junie/test') {
      await handleModelTest(req, res)
    } else if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' })
      res.end('pi-junie proxy — running')
    } else {
      sendJson(res, 404, { error: { message: 'Not found', type: 'not_found' } })
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res)
  })

  const boundPort = await new Promise<number>((resolve) => {
    server.listen(0, 'localhost', () => {
      const addr = server.address()
      if (addr && typeof addr === 'object') resolve((addr as { port: number }).port)
      else resolve(0)
    })
  })

  return { server, port: boundPort }
}

function handleCors(res: ServerResponse) {
  res.writeHead(204, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, anthropic-version',
    'Access-Control-Max-Age': '86400',
  })
  res.end()
}

async function handleResponses(req: IncomingMessage, res: ServerResponse) {
  try {
    const auth = requireAuth(req)
    const payload = await readPayload(req)
    await pipeUpstream(await forwardResponses(payload, auth), res, Boolean(payload.stream))
  } catch (e) {
    sendError(res, e)
  }
}

async function handleMessages(req: IncomingMessage, res: ServerResponse) {
  try {
    const auth = requireAuth(req)
    const payload = await readPayload(req)
    await pipeUpstream(await forwardAnthropic(payload, auth), res, Boolean(payload.stream))
  } catch (e) {
    sendError(res, e)
  }
}

/**
 * Google route. pi-ai's @google/genai client posts to
 * /google/v1beta/models/<model>:<method> (method being generateContent or
 * streamGenerateContent, the latter with ?alt=sse); this rewrites it onto the
 * Grazie Vertex path. Request and response bodies pass through untouched —
 * the Grazie backend speaks the same generateContent schema.
 */
async function handleGoogle(req: IncomingMessage, res: ServerResponse, url: URL) {
  try {
    const auth = requireAuth(req)
    const [model, method] = getGoogleRequestParams(url)
    const body = await readBody(req)
    await pipeUpstream(
      await forwardGoogle(model, method, url.search, body, auth),
      res,
      url.searchParams.get('alt') === 'sse',
    )
  } catch (e) {
    sendError(res, e)
  }
}

function handleModels(_req: IncomingMessage, res: ServerResponse) {
  const models = KNOWN_GRAZIE_MODELS.map((id) => ({
    id,
    object: 'model',
    created: 0,
    owned_by: id.split('-')[0],
  }))
  sendJson(res, 200, { object: 'list', data: models })
}

async function handleModelTest(req: IncomingMessage, res: ServerResponse) {
  try {
    const auth = requireAuth(req)
    sendJson(res, 200, await probeAllModels(auth))
  } catch (e) {
    sendError(res, e)
  }
}

async function handleBalance(req: IncomingMessage, res: ServerResponse) {
  try {
    const auth = requireAuth(req)
    const test = await fetchAuthTest(auth)

    if (!test.ok) {
      // Pass the upstream detail through — "no active licence" and "token
      // expired" are very different problems for the user.
      const body = (await test.text().catch(() => '')).trim()
      let detail = body.slice(0, 200)
      try {
        const errorResult = JSON.parse(body) as { message: string }
        detail = errorResult?.message ?? detail
      } catch {
        /* not JSON — use the raw body */
      }
      sendJson(res, test.status, {
        error: {
          message: `Balance check failed: HTTP ${test.status}${detail ? ` — ${detail}` : ''}`,
          type: 'upstream_error',
        },
      })
      return
    }
    // TODO: sanitize the read data. Perhaps using zod?
    const info = await test.json()
    sendJson(res, 200, info)
  } catch (e) {
    sendError(res, e)
  }
}

/** Request lacks any usable credential. */
class NotAuthenticatedError extends Error {
  constructor() {
    super('Not authenticated — run /login in Pi')
  }
}

/** Upstream answered with an error; carries its status and body through. */
class UpstreamError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(body)
  }
}

/** Request body is not parseable JSON. */
class MalformedJsonError extends Error {
  constructor(body: string) {
    super(`Malformed JSON body: ${body.slice(0, 200)}`)
  }
}

/** Google route path does not match the /models/<id>:<method> shape. */
class UnsupportedGooglePathError extends Error {
  constructor(pathname: string) {
    super(`Unsupported Google path: ${pathname}`)
  }
}

function sendError(res: ServerResponse, e: unknown): void {
  if (e instanceof NotAuthenticatedError) {
    sendJson(res, 401, { error: { message: e.message, type: 'auth_error' } })
    return
  }
  if (e instanceof MalformedJsonError) {
    sendJson(res, 400, { error: { message: e.message, type: 'invalid_json' } })
    return
  }
  if (e instanceof UnsupportedGooglePathError) {
    sendJson(res, 404, { error: { message: e.message, type: 'not_found' } })
    return
  }
  if (e instanceof UnsupportedModelError) {
    sendJson(res, 400, { error: { message: e.message, type: 'invalid_request' } })
    return
  }
  if (e instanceof UpstreamError) {
    sendJson(res, e.status, { error: { message: e.message, type: 'upstream_error', code: e.status } })
    return
  }
  if (e instanceof FreeGoogleApiRejectedError) {
    sendJson(res, 503, { error: { message: e.message, type: 'upstream_error', code: 503 } })
    return
  }
  sendJson(res, 500, { error: { message: extractErrorMessage(e), type: 'internal_error' } })
}

/** Guard: reject requests without auth. Returns the header to forward. */
function requireAuth(req: IncomingMessage): string {
  const auth = getAuthHeader(req)
  if (!auth) throw new NotAuthenticatedError()
  return auth
}

/** Shared tail of every chat route: forward errors, pipe streams, pass JSON. */
async function pipeUpstream(upstream: Response, res: ServerResponse, stream: boolean): Promise<void> {
  if (!upstream.ok) {
    throw new UpstreamError(upstream.status, await upstream.text())
  }

  if (stream) {
    await pipeSSE(upstream, res)
  } else {
    const data = await upstream.json()
    sendJson(res, 200, data)
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
}

/** Read and parse the JSON request body. */
async function readPayload(req: IncomingMessage): Promise<ModelPayload> {
  const body = await readBody(req)
  // TODO: potentially unsafe, maybe use zod?
  try {
    return JSON.parse(body) as ModelPayload
  } catch {
    throw new MalformedJsonError(body)
  }
}

function getGoogleRequestParams(url: URL) {
  const match = url.pathname.match(/\/models\/([^:/]+):(\w+)$/)
  if (!match) throw new UnsupportedGooglePathError(url.pathname)
  const [, model, method] = match
  return [model, method]
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  })
  res.end(body)
}

function getAuthHeader(req: IncomingMessage) {
  // The @google/genai SDK sends the key as x-goog-api-key, everything else as
  // a bearer token in Authorization.
  const googleKey = req.headers['x-goog-api-key']
  if (!req.headers.authorization && typeof googleKey === 'string') {
    return `Bearer ${googleKey}`
  }
  return req.headers.authorization
}

async function pipeSSE(upstreamRes: Response, res: ServerResponse): Promise<void> {
  const reader = upstreamRes.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined
  if (!reader) {
    // No body (e.g. upstream 204) — mirror the status instead of streaming nothing.
    res.writeHead(upstreamRes.status)
    res.end()
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  const decoder = new TextDecoder()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done || value === undefined) break
      res.write(decoder.decode(value, { stream: true }))
    }
  } catch {
    // upstream stream died mid-read — nothing to salvage, just close cleanly.
    // (Deliberately untested: reachable only by killing a real stream.)
  }
  res.end()
}
