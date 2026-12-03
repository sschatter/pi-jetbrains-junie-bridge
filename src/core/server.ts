/** The proxy's HTTP surface; Grazie knowledge lives in grazie-api.ts. */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { ReadableStreamDefaultReader } from 'node:stream/web'
import { KNOWN_GRAZIE_MODELS } from './models'
import {
  extractErrorMessage,
  fetchAuthTest,
  forwardAnthropic,
  forwardGoogle,
  forwardOpenAI,
  forwardResponses,
  probeAllModels,
  UnsupportedModelError,
  type ModelPayload,
} from './grazie-api'

// ─── Proxy State (non-auth) ─────────────────────────────────────────────────

// ─── HTTP Helpers ───────────────────────────────────────────────────────────
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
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
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  const reader = upstreamRes.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined
  if (!reader) {
    res.end()
    return
  }

  const decoder = new TextDecoder()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done || value === undefined) break
      res.write(decoder.decode(value, { stream: true }))
    }
  } catch {
    // stream closed
  }
  res.end()
}

// ─── Error Helpers ───────────────────────────────────────────────────────────

/** A failure the proxy knows how to phrase for the client. Thrown by guards
 *  and helpers, rendered by the route handlers' catch. */
class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    message: string,
  ) {
    super(message)
  }
}

function sendError(res: ServerResponse, e: unknown): void {
  if (e instanceof HttpError) {
    sendJson(res, e.status, { error: { message: e.message, type: e.type, code: e.status } })
    return
  }
  if (e instanceof UnsupportedModelError) {
    sendJson(res, 400, { error: { message: e.message, type: 'invalid_request' } })
    return
  }
  sendJson(res, 500, { error: { message: extractErrorMessage(e), type: 'internal_error' } })
}

/** Guard: reject requests without auth. Returns the header to forward. */
function requireAuth(req: IncomingMessage, fallback?: string): string {
  const auth = getAuthHeader(req) || fallback
  if (!auth) throw new HttpError(401, 'auth_error', 'Not authenticated — run /login in Pi')
  return auth
}

/** Read and parse the JSON request body. */
async function readPayload(req: IncomingMessage): Promise<ModelPayload> {
  const body = await readBody(req)
  // TODO: potentially unsafe, maybe use zod?
  try {
    return JSON.parse(body) as ModelPayload
  } catch {
    throw new HttpError(400, 'invalid_json', `Malformed JSON body: ${body.slice(0, 200)}`)
  }
}

/** Shared tail of every chat route: forward errors, pipe streams, pass JSON. */
async function pipeUpstream(upstream: Response, res: ServerResponse, stream: boolean): Promise<void> {
  if (!upstream.ok) {
    const text = await upstream.text()
    throw new HttpError(upstream.status, 'upstream_error', text)
  }

  if (stream) {
    await pipeSSE(upstream, res)
  } else {
    const data = await upstream.json()
    sendJson(res, 200, data)
  }
}

// ─── Route Handlers ─────────────────────────────────────────────────────────
async function handleChatCompletions(req: IncomingMessage, res: ServerResponse) {
  try {
    const auth = requireAuth(req)
    const payload = await readPayload(req)
    await pipeUpstream(await forwardOpenAI(payload, auth), res, Boolean(payload.stream))
  } catch (e) {
    sendError(res, e)
  }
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

function getGoogleRequestParams(url: URL) {
  const match = url.pathname.match(/\/models\/([^:/]+):(\w+)$/)
  if (!match) throw new HttpError(404, 'not_found', `Unsupported Google path: ${url.pathname}`)
  const [, model, method] = match
  return [model, method]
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

// ─── Server ─────────────────────────────────────────────────────────────────

export async function startServer() {
  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, anthropic-version',
        'Access-Control-Max-Age': '86400',
      })
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname

    if (req.method === 'POST' && (path === '/v1/responses' || path === '/responses')) {
      await handleResponses(req, res)
    } else if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
      await handleChatCompletions(req, res)
    } else if (req.method === 'POST' && path === '/v1/messages') {
      await handleMessages(req, res)
    } else if (req.method === 'POST' && path.startsWith('/google/')) {
      await handleGoogle(req, res, url)
    } else if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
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
