/** The Junie/Grazie client — the only module that talks upstream.
 *  Forwarders throw UnsupportedModelError for wrong-family models; upstream
 *  477 (X-Free-Google-Api rejected) flips a one-way flag and yields a 503. */

import { KNOWN_GRAZIE_MODELS } from './models'

export type Headers = Record<string, string>

// ─── Upstream Config ─────────────────────────────────────────────────────────
const UPSTREAM_BASE = 'https://ingrazzio-cloud-prod.labs.jb.gg'
const GRAZIE_AUTH_BASE = 'https://ingrazzio-cloud-prod.labs.jb.gg'

// Balance/quota lookups back a status line and the /junie command — better to
// report a missing number than to keep the user waiting.
const BALANCE_TIMEOUT_MS = 8000

// X-Free-Google-Api can start rejected (upstream 477); the flag flips off
// once and stays off for the proxy's lifetime.
const grazieState: { freeGoogleApi: boolean } = { freeGoogleApi: true }

// ─── Model ID Mapping ───────────────────────────────────────────────────────
const OPENAI_MODEL_MAP: Headers = {
  'openai-gpt-5-6-luna': 'gpt-5.6-luna',
  'openai-gpt-5-6-terra': 'gpt-5.6-terra',
  'openai-gpt-5-6-sol': 'gpt-5.6-sol',
  'openai-gpt-6-astra': 'gpt-6-astra',
  'openai-gpt-6-luna': 'gpt-6-luna',
  'openai-gpt-6-sol': 'gpt-6-sol',
  'openai-gpt-6-1-sol': 'gpt-6.1-sol',
  'openai-gpt-6-1-terra': 'gpt-6.1-terra',
}

// xAI models — same OpenAI Responses API surface, but the Grazie backend needs
// X-LLM-Model: grok to route them (see grokHeaders below).
const GROK_MODEL_MAP: Headers = {
  'grok-4-6': 'grok-4.6',
  'grok-4-7': 'grok-4.7',
}

function resolveOpenAIModelId(modelId: string) {
  return OPENAI_MODEL_MAP[modelId] ?? GROK_MODEL_MAP[modelId] ?? modelId
}

function isOpenAIModel(id: string) {
  return id.startsWith('openai-')
}
function isAnthropicModel(id: string) {
  return id.startsWith('claude-')
}
function isGrokModel(id: string) {
  return id.startsWith('grok-')
}
function isGeminiModel(id: string) {
  return id.startsWith('gemini-')
}

// Google models are not served on an OpenAI-shaped route: Junie talks to them
// through a Vertex-style generateContent path (LLMAccess$Companion.
// googleGenerateContent), with "jetbrains-grazie" as the project.
const GOOGLE_PROJECT = 'jetbrains-grazie'
function googlePath(model: string, method: string) {
  return `/v1beta1/projects/${GOOGLE_PROJECT}/locations/global/publishers/google/models/${model}:${method}`
}

// ─── Headers ─────────────────────────────────────────────────────────────────
const grazieAgent = '{"name":"junie:cli","version":"26.11.4"}'

function openaiHeaders(authHeader: string): Headers {
  const h: Headers = {
    Authorization: authHeader,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream,application/json',
    'Accept-Encoding': 'identity',
    'Grazie-Agent': grazieAgent,
    'X-LLM-Model': 'openai',
    'X-Keep-Path': 'true',
    'Openai-Version': '2020-11-07',
    'X-Accept-EAP-License': 'false',
  }
  if (grazieState.freeGoogleApi) h['X-Free-Google-Api'] = 'true'
  return h
}

// Grok goes through the same OpenAI Responses payload/path, only the
// X-LLM-Model routing header differs (LlmProvider.XAI → "grok" in
// IngrazzioLLMAccessKt).
function grokHeaders(authHeader: string): Headers {
  return { ...openaiHeaders(authHeader), 'X-LLM-Model': 'grok' }
}

function googleHeaders(authHeader: string): Headers {
  return { ...openaiHeaders(authHeader), 'X-LLM-Model': 'google' }
}

function anthropicHeaders(authHeader: string) {
  const h: Headers = {
    Authorization: authHeader,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream,application/json',
    'Accept-Encoding': 'identity',
    'Grazie-Agent': grazieAgent,
    'X-LLM-Model': 'anthropic',
    'X-Keep-Path': 'true',
    'Openai-Version': '2020-11-07',
    'X-Accept-EAP-License': 'false',
  }
  if (grazieState.freeGoogleApi) h['X-Free-Google-Api'] = 'true'
  return h
}

// ─── Payload Sanitization ───────────────────────────────────────────────────
const OPENAI_ALLOWED = new Set([
  'model',
  'messages',
  'max_tokens',
  'temperature',
  'top_p',
  'stream',
  'stream_options',
  'stop',
  'tools',
  'tool_choice',
  'seed',
  'response_format',
  'max_completion_tokens',
  'reasoning_effort',
])

const ANTHROPIC_ALLOWED = new Set([
  'model',
  'messages',
  'max_tokens',
  'system',
  'metadata',
  'stop_sequences',
  'stream',
  'temperature',
  'top_p',
  'top_k',
  'tools',
  'tool_choice',
  'thinking',
  'output_config',
])

// OpenAI Responses API (/v1/responses) — the only OpenAI surface on the Grazie
// backend that accepts `reasoning.effort` together with function tools. The
// allow-list mirrors the fields of the upstream CreateResponsePayload schema;
// anything Pi sends that the backend doesn't understand (e.g. max_output_tokens,
// service_tier) is dropped to avoid strict-deserialization errors.
const RESPONSES_ALLOWED = new Set([
  'model',
  'input',
  'instructions',
  'metadata',
  'tools',
  'tool_choice',
  'include',
  'reasoning',
  'text',
  'response_format',
  'parallel_tool_calls',
  'prompt_cache_key',
  'prompt_cache_retention',
  'previous_response_id',
  'store',
  'stream',
  'temperature',
  'top_p',
  'cache_control',
])

export type JsonRecord = Record<string, unknown>
export type ModelPayload = JsonRecord & { model: string }

/** Thrown by forwarders for models that don't belong on their endpoint (→ 400). */
export class UnsupportedModelError extends Error {
  constructor(
    public readonly model: string,
    public readonly endpoint: string,
  ) {
    super(`Model ${model} is not supported via ${endpoint}.`)
  }
}

function sanitizeOpenAI(payload: ModelPayload): JsonRecord {
  const safe: ModelPayload = { model: payload.model }
  for (const [k, v] of Object.entries(payload)) {
    if (OPENAI_ALLOWED.has(k)) safe[k] = v
  }
  safe.model = resolveOpenAIModelId(payload.model)
  if (safe.stream) {
    safe.stream_options = { include_usage: true, ...(safe.stream_options || {}) }
  }
  return safe
}

function sanitizeResponses(payload: ModelPayload): JsonRecord {
  const safe: ModelPayload = { model: payload.model }
  for (const [k, v] of Object.entries(payload)) {
    if (RESPONSES_ALLOWED.has(k)) safe[k] = v
  }
  safe.model = resolveOpenAIModelId(payload.model)
  return safe
}

function sanitizeAnthropic(payload: ModelPayload): JsonRecord {
  const safe: JsonRecord = {}
  for (const [k, v] of Object.entries(payload)) {
    if (ANTHROPIC_ALLOWED.has(k)) {
      safe[k] = k === 'system' ? sanitizeSystem(v) : v
    }
  }
  return safe
}

function sanitizeSystem(system: unknown): unknown {
  if (!Array.isArray(system)) return system
  return (system as unknown[]).map((block) => {
    if (typeof block !== 'object' || block === null || !('cache_control' in (block as JsonRecord))) return block
    const { cache_control, ...rest } = block as JsonRecord & { cache_control: unknown }
    if (typeof cache_control !== 'object' || cache_control === null) return block
    const cc = cache_control as JsonRecord
    return { ...rest, cache_control: { type: cc['type'] } }
  })
}

// ─── Upstream Requests ──────────────────────────────────────────────────────
function rejectFreeGoogleApi(): Response | undefined {
  // Upstream 477 means "X-Free-Google-Api not accepted here" — flip the flag
  // off once and tell the client to retry; the retry omits the header.
  if (!grazieState.freeGoogleApi) return undefined
  grazieState.freeGoogleApi = false
  return new Response('upstream returned 477, retrying without X-Free-Google-Api', { status: 503 })
}

function requireOpenAI(payload: ModelPayload, endpoint: string): void {
  if (!isOpenAIModel(payload.model)) throw new UnsupportedModelError(payload.model, endpoint)
}

function requireResponses(payload: ModelPayload, endpoint: string): void {
  if (!isOpenAIModel(payload.model) && !isGrokModel(payload.model)) {
    throw new UnsupportedModelError(payload.model, endpoint)
  }
}

function requireAnthropic(payload: ModelPayload, endpoint: string): void {
  if (!isAnthropicModel(payload.model)) throw new UnsupportedModelError(payload.model, endpoint)
}

export async function forwardOpenAI(payload: ModelPayload, authHeader: string) {
  requireOpenAI(payload, '/v1/chat/completions. Use claude-* models via /v1/messages')
  const url = `${UPSTREAM_BASE}/v1/chat/completions`
  const body = sanitizeOpenAI(payload)
  const res = await fetch(url, {
    method: 'POST',
    headers: openaiHeaders(authHeader),
    body: JSON.stringify(body),
  })
  if (res.status === 477) return rejectFreeGoogleApi() ?? res
  return res
}

export async function forwardResponses(payload: ModelPayload, authHeader: string) {
  requireResponses(payload, '/v1/responses. Use claude-* models via /v1/messages')
  const url = `${UPSTREAM_BASE}/v1/responses`
  const body = sanitizeResponses(payload)
  const headers = isGrokModel(payload.model) ? grokHeaders(authHeader) : openaiHeaders(authHeader)
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  if (res.status === 477) return rejectFreeGoogleApi() ?? res
  return res
}

export async function forwardGoogle(model: string, method: string, search: string, body: string, authHeader: string) {
  if (!isGeminiModel(model)) throw new UnsupportedModelError(model, `the Google route`)
  const url = `${UPSTREAM_BASE}${googlePath(model, method)}${search}`
  const res = await fetch(url, {
    method: 'POST',
    headers: googleHeaders(authHeader),
    body,
  })
  if (res.status === 477) return rejectFreeGoogleApi() ?? res
  return res
}

export async function forwardAnthropic(payload: ModelPayload, authHeader: string) {
  requireAnthropic(payload, '/v1/messages. It should use /v1/chat/completions')
  const url = `${UPSTREAM_BASE}/v1/messages`
  const body = sanitizeAnthropic(payload)
  const res = await fetch(url, {
    method: 'POST',
    headers: anthropicHeaders(authHeader),
    body: JSON.stringify(body),
  })
  if (res.status === 477) return rejectFreeGoogleApi() ?? res
  return res
}

// ─── Balance ─────────────────────────────────────────────────────────────────
/** Raw Grazie /auth/test response — license info and remaining balance. */
export async function fetchAuthTest(authHeader: string): Promise<Response> {
  return fetch(`${GRAZIE_AUTH_BASE}/auth/test`, {
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
  })
}

// ─── Model Health Check ─────────────────────────────────────────────────────
const TEST_TIMEOUT_MS = 30_000

// One dispatch for the family decision, one table deriving everything else —
// url, headers and body shape for a family live side by side. A minimal
// prompt per family: just enough to prove the route, the model tag and the
// licence are alive. Non-streaming: one round-trip each.
const TEST_PROMPT = 'Reply with the single word: ok'

type ModelFamily = 'anthropic' | 'gemini' | 'openai'
type ModelRoute = {
  url: (modelId: string) => string
  headers: (authHeader: string, modelId: string) => Headers
  body: (modelId: string) => JsonRecord
}

const TEST_ROUTES: Record<ModelFamily, ModelRoute> = {
  anthropic: {
    url: () => `${UPSTREAM_BASE}/v1/messages`,
    headers: anthropicHeaders,
    body: (model) => ({
      model,
      max_tokens: 16,
      messages: [{ role: 'user', content: TEST_PROMPT }],
    }),
  },
  gemini: {
    url: (model) => `${UPSTREAM_BASE}${googlePath(model, 'generateContent')}`,
    headers: googleHeaders,
    body: () => ({
      contents: [{ role: 'user', parts: [{ text: TEST_PROMPT }] }],
      generationConfig: { maxOutputTokens: 16 },
    }),
  },
  openai: {
    url: () => `${UPSTREAM_BASE}/v1/responses`,
    headers: (authHeader, model) => (isGrokModel(model) ? grokHeaders(authHeader) : openaiHeaders(authHeader)),
    body: (model) => ({
      model: resolveOpenAIModelId(model),
      input: [{ role: 'user', content: TEST_PROMPT }],
      max_output_tokens: 16,
    }),
  },
}

function testFamily(modelId: string): ModelFamily {
  return isAnthropicModel(modelId) ? 'anthropic' : isGeminiModel(modelId) ? 'gemini' : 'openai'
}

export type ModelTestResult = {
  id: string
  ok: boolean
  status: number
  latencyMs: number
  error?: string
}

export async function probeAllModels(authHeader: string) {
  const started = Date.now()
  const results = await Promise.all(KNOWN_GRAZIE_MODELS.map((m) => probeModel(m, authHeader)))
  return { totalMs: Date.now() - started, results }
}

async function probeModel(modelId: string, authHeader: string): Promise<ModelTestResult> {
  const started = Date.now()
  try {
    const route = TEST_ROUTES[testFamily(modelId)]
    const res = await fetch(route.url(modelId), {
      method: 'POST',
      headers: route.headers(authHeader, modelId),
      body: JSON.stringify(route.body(modelId)),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).trim()
      let detail = text.slice(0, 200)
      try {
        const errorDetails = JSON.parse(text) as { message: string }
        detail = errorDetails?.message ?? detail
      } catch {
        /* not JSON */
      }
      return { id: modelId, ok: false, status: res.status, latencyMs, error: detail || `HTTP ${res.status}` }
    }
    return { id: modelId, ok: true, status: res.status, latencyMs }
  } catch (e) {
    return { id: modelId, ok: false, status: 0, latencyMs: Date.now() - started, error: extractErrorMessage(e) }
  }
}

// ─── Error Helpers ──────────────────────────────────────────────────────────
export function extractErrorMessage(e: unknown): string {
  const err = e as Error & { cause?: Error & { code?: string; cause?: Error } }
  const parts: string[] = [err?.message ?? String(e)]
  const cause = err?.cause
  if (cause) {
    parts.push(cause.message ?? String(cause))
    if (cause.code) parts.push(`code=${cause.code}`)
    const inner = cause.cause
    if (inner) parts.push(inner.message ?? String(inner))
  }
  return parts.filter(Boolean).join(' — ')
}
