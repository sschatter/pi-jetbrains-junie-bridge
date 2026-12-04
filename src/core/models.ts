/**
 * Junie model definitions for Pi extension provider registration.
 * GRAZIE_MODELS is the catalog (id plus params). KNOWN_GRAZIE_MODELS and
 * MODELS_BY_ID are derived from it, so a model cannot exist without metadata.
 * buildProviderModels(): builds ProviderModelConfig[] for pi.registerProvider().
 */
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'
import type { Api, Model, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { GOOGLE_ROUTES_PREFIX } from './server'

/** What this provider registers: only chat models. The pi package exports
 *  just the union, so narrow it once at the producer. */
export type ChatModelConfig = Extract<ProviderModelConfig, { type?: 'chat' }>

type GrazieModel = {
  id: string
  reasoning: boolean
  contextWindow: number
  maxTokens: number
  upstreamId?: string
  // Omitted: pi's default for that API. A null level is unsupported, not the default.
  thinkingLevelMap?: ThinkingLevelMap
}

// OpenAI Responses API exposes xhigh natively and maps off to none.
const OPEN_AI_THINKING: ThinkingLevelMap = {
  off: 'none',
  xhigh: 'xhigh',
}

const GROK_THINKING: ThinkingLevelMap = {
  ...OPEN_AI_THINKING,
  off: null,
}

// Anthropic natively supports xhigh and max on Claude 5.
const CLAUDE_THINKING: ThinkingLevelMap = {
  xhigh: 'xhigh',
  max: 'max',
}

// Fable requires thinking; off is unsupported upstream.
const CLAUDE_FABLE_THINKING: ThinkingLevelMap = {
  ...CLAUDE_THINKING,
  off: null,
}

// Claude 5.5 models reject off and minimal upstream.
const CLAUDE_5_5_THINKING: ThinkingLevelMap = {
  ...CLAUDE_THINKING,
  off: null,
  minimal: null,
}

const CLAUDE_HAIKU_5_5_THINKING: ThinkingLevelMap = {
  ...CLAUDE_THINKING,
  minimal: null,
}

// all known models -- prettier turned off to prevent multi-line formatting here which looks awkward
// prettier-ignore
const GRAZIE_MODELS: GrazieModel[] = [
  // Anthropic: passthrough via ingrazzio-cloud-prod /v1/messages
  { id: 'claude-sonnet-5', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_THINKING },
  { id: 'claude-sonnet-5-5', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_5_5_THINKING },
  { id: 'claude-haiku-5-5', reasoning: true, contextWindow: 1000000, maxTokens: 64000, thinkingLevelMap: CLAUDE_HAIKU_5_5_THINKING },
  { id: 'claude-opus-5', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_THINKING },
  { id: 'claude-opus-5-5', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_5_5_THINKING },
  { id: 'claude-fable-5-1', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_FABLE_THINKING },
  { id: 'claude-fable-5-2', reasoning: true, contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: CLAUDE_FABLE_THINKING },

  // OpenAI: passthrough via ingrazzio-cloud-prod /v1/responses (OpenAI Responses API)
  { id: 'openai-gpt-5-6-luna', upstreamId: 'gpt-5.6-luna', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-5-6-terra', upstreamId: 'gpt-5.6-terra', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-5-6-sol', upstreamId: 'gpt-5.6-sol', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-astra', upstreamId: 'gpt-6-astra', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-2-astra', upstreamId: 'gpt-6.2-astra', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-luna', upstreamId: 'gpt-6-luna', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-sol', upstreamId: 'gpt-6-sol', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-1-sol', upstreamId: 'gpt-6.1-sol', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-2-sol', upstreamId: 'gpt-6.2-sol', reasoning: true, contextWindow: 1000000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },
  { id: 'openai-gpt-6-1-terra', upstreamId: 'gpt-6.1-terra', reasoning: true, contextWindow: 1050000, maxTokens: 32768, thinkingLevelMap: OPEN_AI_THINKING },

  // xAI: passthrough via ingrazzio-cloud-prod /v1/responses with X-LLM-Model: grok
  { id: 'grok-4-6', upstreamId: 'grok-4.6', reasoning: true, contextWindow: 500000, maxTokens: 32768, thinkingLevelMap: GROK_THINKING },
  { id: 'grok-4-7', upstreamId: 'grok-4.7', reasoning: true, contextWindow: 500000, maxTokens: 32768, thinkingLevelMap: GROK_THINKING },

  // Google: passthrough via the Vertex-style generateContent path with
  // X-LLM-Model: google. Unlike the other families these keep their upstream
  // IDs verbatim (dots included): pi-ai detects Gemini 3 thinking support by
  // matching /gemini-3(\.\d+)?-(pro|flash)/ against the model ID, and a
  // dash-normalised ID would silently fall back to the Gemini 2 budget API.
  { id: 'gemini-3.7-flash', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
  { id: 'gemini-3.8-flash', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
  { id: 'gemini-4-argon', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
  { id: 'gemini-4-carbon', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
  { id: 'gemini-4-hydrogen', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
  { id: 'gemini-4-neon', reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
]

export const KNOWN_GRAZIE_MODELS: string[] = GRAZIE_MODELS.map((model) => model.id)

const MODELS_BY_ID = new Map(GRAZIE_MODELS.map((model) => [model.id, model]))

export function resolveUpstreamModelId(id: string): string {
  return MODELS_BY_ID.get(id)?.upstreamId || id
}

type Compat = Model<Api>['compat']

// Compat flags per provider type
const OPENAI_COMPAT: Compat = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: false,
}

const CLAUDE_COMPAT: Compat = {
  forceAdaptiveThinking: true,
  supportsEagerToolInputStreaming: false,
  supportsLongCacheRetention: false,
}

const PREFIX_BY_TYPE: Record<string, string> = {
  claude: 'claude-',
  grok: 'grok-',
  gemini: 'gemini-',
  openai: 'openai-',
}

export function buildProviderModels(type: string, port: number): ChatModelConfig[] {
  const prefix = PREFIX_BY_TYPE[type]
  // Gemini goes through pi-ai's Google client, which ignores the OpenAI/Claude
  // compat flags; leave them off rather than sending misleading ones.
  const compat = type === 'claude' ? CLAUDE_COMPAT : type === 'gemini' ? undefined : OPENAI_COMPAT
  const models: ChatModelConfig[] = []
  for (const model of MODELS_BY_ID.values()) {
    if (model.id.startsWith(prefix)) models.push(buildProviderModel(model, compat, type, port))
  }
  return models
}

function buildProviderModel(source: GrazieModel, compat: Compat | undefined, type: string, port: number) {
  const { id, reasoning, contextWindow, maxTokens } = source
  const model: ChatModelConfig = {
    id,
    name: id + ' (Junie)',
    reasoning,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(compat && { compat }),
    ...(source.thinkingLevelMap && { thinkingLevelMap: source.thinkingLevelMap }),
  }
  if (type === 'claude') {
    model.api = 'anthropic-messages'
    // The anthropic-messages client appends the full path (/v1/messages)
    // itself, so the baseUrl is just the proxy origin.
    model.baseUrl = `http://localhost:${port}`
  } else if (type === 'gemini') {
    // pi-ai drives these with the @google/genai SDK, which appends
    // /models/<id>:generateContent to the baseUrl. The bridge rewrites that
    // onto the Grazie Vertex path (see handleGoogle in server.mjs).
    model.api = 'google-generative-ai'
    model.baseUrl = `http://localhost:${port}${GOOGLE_ROUTES_PREFIX}`
  } else {
    // OpenAI / Grok: use the Responses API so `reasoning.effort` is honoured
    // together with function tools.
    model.api = 'openai-responses'
    model.baseUrl = `http://localhost:${port}/v1`
  }
  return model
}
