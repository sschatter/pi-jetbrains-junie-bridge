import {createServer} from "node:http";
import {isLegacyModel, KNOWN_GRAZIE_MODELS} from "./models.mjs";

// ─── Upstream Config ─────────────────────────────────────────────────────────
const UPSTREAM_BASE = "https://ingrazzio-cloud-prod.labs.jb.gg";
const GRAZIE_AUTH_BASE = "https://ingrazzio-cloud-prod.labs.jb.gg";

// Balance/quota lookups back a status line and the /junie command — better to
// report a missing number than to keep the user waiting.
const BALANCE_TIMEOUT_MS = 8000;

// ─── Proxy State (non-auth) ─────────────────────────────────────────────────
const state = {
  freeGoogleApi: true,
  verbose: false,
  lastAuthHeader: undefined, // cached from last chat request for /junie/balance
};

// ─── Model ID Mapping ───────────────────────────────────────────────────────
const OPENAI_MODEL_MAP = {
  "openai-gpt-5-6-luna":       "gpt-5.6-luna",
  "openai-gpt-5-6-terra":      "gpt-5.6-terra",
  "openai-gpt-5-6-sol":        "gpt-5.6-sol",
  "openai-gpt-6-astra":        "gpt-6-astra",
  "openai-gpt-6-luna":         "gpt-6-luna",
  "openai-gpt-6-sol":          "gpt-6-sol",
  "openai-gpt-6-1-sol":        "gpt-6.1-sol",
  "openai-gpt-6-1-terra":      "gpt-6.1-terra",
};

// xAI models — same OpenAI Responses API surface, but the Grazie backend needs
// X-LLM-Model: grok to route them (see grokHeaders below).
const GROK_MODEL_MAP = {
  "grok-4-6": "grok-4.6",
  "grok-4-7": "grok-4.7",
};

function resolveOpenAIModelId(modelId) {
  return OPENAI_MODEL_MAP[modelId] ?? GROK_MODEL_MAP[modelId] ?? modelId;
}

function isOpenAIModel(id) { return id.startsWith("openai-"); }
function isAnthropicModel(id) { return id.startsWith("claude-"); }
function isGrokModel(id) { return id.startsWith("grok-"); }
function isGeminiModel(id) { return id.startsWith("gemini-"); }

// Google models are not served on an OpenAI-shaped route: Junie talks to them
// through a Vertex-style generateContent path (LLMAccess$Companion.
// googleGenerateContent), with "jetbrains-grazie" as the project.
const GOOGLE_PROJECT = "jetbrains-grazie";
function googlePath(model, method) {
  return `/v1beta1/projects/${GOOGLE_PROJECT}/locations/global/publishers/google/models/${model}:${method}`;
}

// ─── Headers ─────────────────────────────────────────────────────────────────
const grazieAgent = '{"name":"junie:cli","version":"26.11.4"}';

function openaiHeaders(authHeader) {
  const h = {
    "Authorization": authHeader,
    "Content-Type": "application/json",
    "Accept": "text/event-stream,application/json",
    "Accept-Encoding": "identity",
    "Grazie-Agent": grazieAgent,
    "X-LLM-Model": "openai",
    "X-Keep-Path": "true",
    "Openai-Version": "2020-11-07",
    "X-Accept-EAP-License": "false",
  };
  if (state.freeGoogleApi) h["X-Free-Google-Api"] = "true";
  return h;
}

// Grok goes through the same OpenAI Responses payload/path, only the
// X-LLM-Model routing header differs (LlmProvider.XAI → "grok" in
// IngrazzioLLMAccessKt).
function grokHeaders(authHeader) {
  return { ...openaiHeaders(authHeader), "X-LLM-Model": "grok" };
}

function googleHeaders(authHeader) {
  return { ...openaiHeaders(authHeader), "X-LLM-Model": "google" };
}

function anthropicHeaders(authHeader) {
  const h = {
    "Authorization": authHeader,
    "Content-Type": "application/json",
    "Accept": "text/event-stream,application/json",
    "Accept-Encoding": "identity",
    "Grazie-Agent": grazieAgent,
    "X-LLM-Model": "anthropic",
    "X-Keep-Path": "true",
    "Openai-Version": "2020-11-07",
    "X-Accept-EAP-License": "false",
  };
  if (state.freeGoogleApi) h["X-Free-Google-Api"] = "true";
  return h;
}

// ─── Payload Sanitization ───────────────────────────────────────────────────
const OPENAI_ALLOWED = new Set([
  "model", "messages", "max_tokens", "temperature", "top_p",
  "stream", "stream_options", "stop", "tools", "tool_choice", "seed",
  "response_format", "max_completion_tokens", "reasoning_effort",
]);

const ANTHROPIC_ALLOWED = new Set([
  "model", "messages", "max_tokens", "system", "metadata",
  "stop_sequences", "stream", "temperature", "top_p", "top_k",
  "tools", "tool_choice", "thinking", "output_config",
]);

// OpenAI Responses API (/v1/responses) — the only OpenAI surface on the Grazie
// backend that accepts `reasoning.effort` together with function tools. The
// allow-list mirrors the fields of the upstream CreateResponsePayload schema;
// anything Pi sends that the backend doesn't understand (e.g. max_output_tokens,
// service_tier) is dropped to avoid strict-deserialization errors.
const RESPONSES_ALLOWED = new Set([
  "model", "input", "instructions", "metadata", "tools", "tool_choice",
  "include", "reasoning", "text", "response_format", "parallel_tool_calls",
  "prompt_cache_key", "prompt_cache_retention", "previous_response_id",
  "store", "stream", "temperature", "top_p", "cache_control",
]);

function sanitizeOpenAI(payload) {
  const safe = {};
  for (const [k, v] of Object.entries(payload)) {
    if (OPENAI_ALLOWED.has(k)) safe[k] = v;
  }
  safe.model = resolveOpenAIModelId(payload.model);
  if (safe.stream) {
    safe.stream_options = { include_usage: true, ...(safe.stream_options || {}) };
  }
  return safe;
}

function sanitizeResponses(payload) {
  const safe = {};
  for (const [k, v] of Object.entries(payload)) {
    if (RESPONSES_ALLOWED.has(k)) safe[k] = v;
  }
  safe.model = resolveOpenAIModelId(payload.model);
  return safe;
}

function sanitizeAnthropic(payload) {
  const safe = {};
  for (const [k, v] of Object.entries(payload)) {
    if (ANTHROPIC_ALLOWED.has(k)) {
      safe[k] = k === "system" ? sanitizeSystem(v) : v;
    }
  }
  return safe;
}

function sanitizeSystem(system) {
  if (!Array.isArray(system)) return system;
  return system.map((block) => {
    if (typeof block !== "object" || block === null || !("cache_control" in block)) return block;
    const { cache_control, ...rest } = block;
    if (typeof cache_control !== "object" || cache_control === null) return block;
    return { ...rest, cache_control: { type: cache_control.type } };
  });
}

// ─── Upstream Requests ──────────────────────────────────────────────────────
async function forwardOpenAI(payload, authHeader) {
  const url = `${UPSTREAM_BASE}/v1/chat/completions`;
  const body = sanitizeOpenAI(payload);
  const res = await fetch(url, {
    method: "POST",
    headers: openaiHeaders(authHeader),
    body: JSON.stringify(body),
  });
  if (res.status === 477 && state.freeGoogleApi) {
    state.freeGoogleApi = false;
    return new Response("upstream returned 477, retrying without X-Free-Google-Api", { status: 503 });
  }
  return res;
}

async function forwardResponses(payload, authHeader) {
  const url = `${UPSTREAM_BASE}/v1/responses`;
  const body = sanitizeResponses(payload);
  const headers = isGrokModel(payload.model) ? grokHeaders(authHeader) : openaiHeaders(authHeader);
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (res.status === 477 && state.freeGoogleApi) {
    state.freeGoogleApi = false;
    return new Response("upstream returned 477, retrying without X-Free-Google-Api", { status: 503 });
  }
  return res;
}

async function forwardGoogle(model, method, search, body, authHeader) {
  const url = `${UPSTREAM_BASE}${googlePath(model, method)}${search}`;
  const res = await fetch(url, {
    method: "POST",
    headers: googleHeaders(authHeader),
    body,
  });
  if (res.status === 477 && state.freeGoogleApi) {
    state.freeGoogleApi = false;
    return new Response("upstream returned 477, retrying without X-Free-Google-Api", { status: 503 });
  }
  return res;
}

async function forwardAnthropic(payload, authHeader) {
  const url = `${UPSTREAM_BASE}/v1/messages`;
  const body = sanitizeAnthropic(payload);
  const res = await fetch(url, {
    method: "POST",
    headers: anthropicHeaders(authHeader),
    body: JSON.stringify(body),
  });
  if (res.status === 477 && state.freeGoogleApi) {
    state.freeGoogleApi = false;
    return new Response("upstream returned 477, retrying without X-Free-Google-Api", { status: 503 });
  }
  return res;
}

// ─── Error Helpers ──────────────────────────────────────────────────────────
function extractErrorMessage(e) {
  const parts = [e.message];
  if (e.cause) {
    parts.push(e.cause.message ?? String(e.cause));
    if (e.cause.code) parts.push(`code=${e.cause.code}`);
    if (e.cause.cause) parts.push(e.cause.cause.message ?? String(e.cause.cause));
  }
  return parts.filter(Boolean).join(" — ");
}

// ─── HTTP Helpers ───────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function getAuthHeader(req) {
  // The @google/genai SDK sends the key as x-goog-api-key, everything else as
  // a bearer token in Authorization.
  const googleKey = req.headers["x-goog-api-key"];
  if (!req.headers.authorization && typeof googleKey === "string") {
    return `Bearer ${googleKey}`;
  }
  return req.headers.authorization;
}

async function pipeSSE(upstreamRes, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  const reader = upstreamRes.body?.getReader();
  if (!reader) { res.end(); return; }

  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
  } catch {
    // stream closed
  }
  res.end();
}

// ─── Route Handlers ─────────────────────────────────────────────────────────

async function handleChatCompletions(req, res) {
  const auth = getAuthHeader(req);
  if (!auth) {
    sendJson(res, 401, { error: { message: "Not authenticated — run /login in Pi", type: "auth_error" } });
    return;
  }
  state.lastAuthHeader = auth;

  try {
    const body = await readBody(req);
    const payload = JSON.parse(body);

    let upstream;
    if (isOpenAIModel(payload.model)) {
      upstream = await forwardOpenAI(payload, auth);
    } else {
      sendJson(res, 400, { error: { message: `Model ${payload.model} is not supported via /v1/chat/completions. Use claude-* models via /v1/messages.`, type: "invalid_request" } });
      return;
    }

    if (!upstream.ok) {
      const text = await upstream.text();
      sendJson(res, upstream.status, { error: { message: text, type: "upstream_error", code: upstream.status } });
      return;
    }

    if (payload.stream) {
      await pipeSSE(upstream, res);
    } else {
      const data = await upstream.json();
      sendJson(res, 200, data);
    }
  } catch (e) {
    sendJson(res, 500, { error: { message: extractErrorMessage(e), type: "internal_error" } });
  }
}

async function handleResponses(req, res) {
  const auth = getAuthHeader(req);
  if (!auth) {
    sendJson(res, 401, { error: { message: "Not authenticated — run /login in Pi", type: "auth_error" } });
    return;
  }
  state.lastAuthHeader = auth;

  try {
    const body = await readBody(req);
    const payload = JSON.parse(body);

    if (!isOpenAIModel(payload.model) && !isGrokModel(payload.model)) {
      sendJson(res, 400, { error: { message: `Model ${payload.model} is not supported via /v1/responses. Use claude-* models via /v1/messages.`, type: "invalid_request" } });
      return;
    }

    const upstream = await forwardResponses(payload, auth);

    if (!upstream.ok) {
      const text = await upstream.text();
      sendJson(res, upstream.status, { error: { message: text, type: "upstream_error", code: upstream.status } });
      return;
    }

    if (payload.stream) {
      await pipeSSE(upstream, res);
    } else {
      const data = await upstream.json();
      sendJson(res, 200, data);
    }
  } catch (e) {
    sendJson(res, 500, { error: { message: extractErrorMessage(e), type: "internal_error" } });
  }
}

async function handleMessages(req, res) {
  const auth = getAuthHeader(req);
  if (!auth) {
    sendJson(res, 401, { error: { message: "Not authenticated — run /login in Pi", type: "auth_error" } });
    return;
  }
  state.lastAuthHeader = auth;

  try {
    const body = await readBody(req);
    const payload = JSON.parse(body);

    if (!isAnthropicModel(payload.model)) {
      sendJson(res, 400, { error: { message: `Model ${payload.model} should use /v1/chat/completions, not /v1/messages.`, type: "invalid_request" } });
      return;
    }

    const upstream = await forwardAnthropic(payload, auth);

    if (!upstream.ok) {
      const text = await upstream.text();
      sendJson(res, upstream.status, { error: { message: text, type: "upstream_error", code: upstream.status } });
      return;
    }

    if (payload.stream) {
      await pipeSSE(upstream, res);
    } else {
      const data = await upstream.json();
      sendJson(res, 200, data);
    }
  } catch (e) {
    sendJson(res, 500, { error: { message: extractErrorMessage(e), type: "internal_error" } });
  }
}

/**
 * Google route. pi-ai's @google/genai client posts to
 * /google/v1beta/models/<model>:<method> (method being generateContent or
 * streamGenerateContent, the latter with ?alt=sse); this rewrites it onto the
 * Grazie Vertex path. Request and response bodies pass through untouched —
 * the Grazie backend speaks the same generateContent schema.
 */
async function handleGoogle(req, res, url) {
  const auth = getAuthHeader(req);
  if (!auth) {
    sendJson(res, 401, { error: { message: "Not authenticated — run /login in Pi", type: "auth_error" } });
    return;
  }
  state.lastAuthHeader = auth;

  const match = url.pathname.match(/\/models\/([^:/]+):(\w+)$/);
  if (!match) {
    sendJson(res, 404, { error: { message: `Unsupported Google path: ${url.pathname}`, type: "not_found" } });
    return;
  }
  const [, model, method] = match;

  if (!isGeminiModel(model)) {
    sendJson(res, 400, { error: { message: `Model ${model} is not a Google model.`, type: "invalid_request" } });
    return;
  }

  try {
    const body = await readBody(req);
    const upstream = await forwardGoogle(model, method, url.search, body, auth);

    if (!upstream.ok) {
      const text = await upstream.text();
      sendJson(res, upstream.status, { error: { message: text, type: "upstream_error", code: upstream.status } });
      return;
    }

    if (url.searchParams.get("alt") === "sse") {
      await pipeSSE(upstream, res);
    } else {
      const data = await upstream.json();
      sendJson(res, 200, data);
    }
  } catch (e) {
    sendJson(res, 500, { error: { message: extractErrorMessage(e), type: "internal_error" } });
  }
}

function handleModels(_req, res) {
  const models = KNOWN_GRAZIE_MODELS
    .filter((id) => !isLegacyModel(id))
    .map((id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: id.split("-")[0],
    }));
  sendJson(res, 200, { object: "list", data: models });
}

// ─── Model Health Check ─────────────────────────────────────────────────────
const TEST_TIMEOUT_MS = 20_000;

// One dispatch for the family decision, one table deriving everything else —
// url, headers and body shape for a family live side by side. A minimal
// prompt per family: just enough to prove the route, the model tag and the
// licence are alive. Non-streaming: one round-trip each.
const TEST_PROMPT = "Reply with the single word: ok";

const TEST_ROUTES = {
  anthropic: {
    url: () => `${UPSTREAM_BASE}/v1/messages`,
    headers: anthropicHeaders,
    body: (model) => ({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: TEST_PROMPT }],
    }),
  },
  gemini: {
    url: (model) => `${UPSTREAM_BASE}${googlePath(model, "generateContent")}`,
    headers: googleHeaders,
    body: () => ({
      contents: [{ role: "user", parts: [{ text: TEST_PROMPT }] }],
      generationConfig: { maxOutputTokens: 16 },
    }),
  },
  openai: {
    url: () => `${UPSTREAM_BASE}/v1/responses`,
    headers: (authHeader, model) => isGrokModel(model) ? grokHeaders(authHeader) : openaiHeaders(authHeader),
    body: (model) => ({
      model: resolveOpenAIModelId(model),
      input: [{ role: "user", content: TEST_PROMPT }],
      max_output_tokens: 16,
    }),
  },
};

function testFamily(model) {
  return isAnthropicModel(model) ? "anthropic"
    : isGeminiModel(model) ? "gemini"
    : "openai";
}

async function probeModel(model, authHeader) {
  const started = Date.now();
  try {
    const route = TEST_ROUTES[testFamily(model)];
    const res = await fetch(route.url(model), {
      method: "POST",
      headers: route.headers(authHeader, model),
      body: JSON.stringify(route.body(model)),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).trim();
      let detail = text.slice(0, 200);
      try { detail = JSON.parse(text).message ?? detail; } catch { /* not JSON */ }
      return { id: model, ok: false, status: res.status, latencyMs, error: detail || `HTTP ${res.status}` };
    }
    return { id: model, ok: true, status: res.status, latencyMs };
  } catch (e) {
    return { id: model, ok: false, status: 0, latencyMs: Date.now() - started, error: extractErrorMessage(e) };
  }
}

async function handleModelTest(req, res) {
  const auth = getAuthHeader(req) || state.lastAuthHeader;
  if (!auth) {
    sendJson(res, 401, { error: { message: "No auth token available — run /login in Pi", type: "auth_error" } });
    return;
  }
  const models = KNOWN_GRAZIE_MODELS.filter((id) => !isLegacyModel(id));
  const started = Date.now();
  const results = await Promise.all(models.map((m) => probeModel(m, auth)));
  sendJson(res, 200, { totalMs: Date.now() - started, results });
}

async function handleBalance(req, res) {
  // Use explicitly provided auth, or fall back to last seen auth from chat requests
  const auth = getAuthHeader(req) || state.lastAuthHeader;
  if (!auth) {
    sendJson(res, 401, { error: { message: "No auth token available — run /login in Pi", type: "auth_error" } });
    return;
  }

  try {
    // All three run concurrently — the quota calls cost ~1s each, and waiting
    // for /auth/test first would make /junie feel sluggish.
    const test = await fetch(`${GRAZIE_AUTH_BASE}/auth/test`, {
      headers: {"Authorization": auth},
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });

    if (!test.ok) {
      // Pass the upstream detail through — "no active licence" and "token
      // expired" are very different problems for the user.
      const body = (await test.text().catch(() => "")).trim();
      let detail = body.slice(0, 200);
      try { detail = JSON.parse(body).message ?? detail; } catch { /* not JSON — use the raw body */ }
      sendJson(res, test.status, {
        error: {
          message: `Balance check failed: HTTP ${test.status}${detail ? ` — ${detail}` : ""}`,
          type: "upstream_error",
        },
      });
      return;
    }
    const info = await test.json();

    sendJson(res, 200, {
      // licenseType (TRIAL / AIP / AIPU / …) exists only on /auth/test
      balanceLeft: info.balanceLeft,
      balanceUnit: info.balanceUnit,
      licenseType: info.licenseType,
      active: info.active,
    });
  } catch (e) {
    sendJson(res, 500, { error: { message: extractErrorMessage(e), type: "internal_error" } });
  }
}
// ─── Server ─────────────────────────────────────────────────────────────────

export async function startServer({ verbose = false } = {}) {
  state.verbose = verbose;

  const server = createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, anthropic-version",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (req.method === "POST" && (path === "/v1/responses" || path === "/responses")) {
      await handleResponses(req, res);
    } else if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      await handleChatCompletions(req, res);
    } else if (req.method === "POST" && path === "/v1/messages") {
      await handleMessages(req, res);
    } else if (req.method === "POST" && path.startsWith("/google/")) {
      await handleGoogle(req, res, url);
    } else if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      handleModels(req, res);
    } else if (req.method === "GET" && path === "/junie/balance") {
      await handleBalance(req, res);
    } else if (req.method === "GET" && path === "/junie/test") {
      await handleModelTest(req, res);
    } else if (req.method === "GET" && path === "/") {
      res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
      res.end("pi-junie proxy — running");
    } else {
      sendJson(res, 404, { error: { message: "Not found", type: "not_found" } });
    }
  });

  const port = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });

  return { server, port };
}
