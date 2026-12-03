import { z } from 'zod'
import pkg from '../../package.json'

const { version: PLUGIN_VERSION } = pkg

const loginSuggestion = '*If this persists, run /login to re-authenticate.*'

const balanceSnapshotSchema = z.object({
  balanceLeft: z.number(),
  balanceUnit: z.unknown(),
  licenseType: z.string().optional(),
})

const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
})

const bridgeErrorSchema = z.object({
  error: z.object({ message: z.string().optional() }).optional(),
})

const healthResultsSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      status: z.number(),
      latencyMs: z.number(),
      error: z.string().optional(),
    }),
  ),
  totalMs: z.number(),
})

type HealthResults = z.infer<typeof healthResultsSchema>

/** Resolves the Junie API key, supplied by the caller to keep this module pi-agnostic. */
export type ApiKeyResolver = () => Promise<string | undefined>

/** Everything the stats functions need to reach the bridge. */
export type Bridge = { port: number; getApiKey: ApiKeyResolver }

export type BalanceSnapshot = z.infer<typeof balanceSnapshotSchema>

export type ModelsResponse = z.infer<typeof modelsResponseSchema>

/** The outcome of a fallible stats call: the value, or what went wrong. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

/** Balance snapshot from the bridge, or an error saying what went wrong. */
export async function fetchBalance(bridge: Bridge): Promise<Result<BalanceSnapshot>> {
  return tryRun(async () => {
    const res = await bridgeFetch(bridge, '/junie/balance', { headers: await authHeaders(bridge) })
    if (!res.ok) throw new Error(await bridgeError(res))
    return parseResponse(balanceSnapshotSchema, await res.json(), 'malformed balance response')
  })
}

/** Model list from the bridge, or an error saying what went wrong. */
export async function fetchModels(bridge: Bridge): Promise<Result<ModelsResponse>> {
  return tryRun(async () => {
    const res = await bridgeFetch(bridge, '/v1/models')
    if (!res.ok) throw new Error(await bridgeError(res))
    return parseResponse(modelsResponseSchema, await res.json(), 'malformed models response')
  })
}

/** Grazie reports credits; /auth/test reports plain USD for some licence types. */
export function makeAmountFormatter(balanceUnit: unknown) {
  const isCredits = balanceUnit === 'CREDITS'
  return (value: number | undefined): string | undefined =>
    typeof value === 'number' && Number.isFinite(value)
      ? formatDollars(isCredits ? creditsToUsd(value) : value)
      : undefined
}

/** The report for the /junie command; `test` probes every model live. */
export function buildReportFor(bridge: Bridge, isTest: boolean): Promise<string> {
  return isTest ? buildTestReport(bridge) : buildReport(bridge)
}

/** Local-only opening text so the overlay can show before the network calls land. */
export function buildPlaceholderReport(bridge: Bridge, isTest: boolean): string {
  const lines = isTest
    ? [
        ...reportHeader(bridge),
        '',
        '**Balance:** loading…',
        '',
        '**Model health check:** probing all models… (this costs a few credits)',
      ]
    : [...reportHeader(bridge), '', '**Balance:** loading…', '', '**Models:** loading…']
  return lines.join('\n')
}

export async function buildTestReport(bridge: Bridge): Promise<string> {
  // In test mode the health check subsumes the plain model list: it shows
  // every model AND whether it answers, so buildReport skips that section.
  // The balance is read before and after the probes: they cost credits, so a
  // single concurrent reading would be neither pre- nor post-test. The
  // delta makes the "costs a few credits" caveat concrete.
  const before = await fetchBalance(bridge)
  const health = await fetchHealth(bridge)
  const after = await fetchBalance(bridge)

  const base = await buildReport(bridge, {
    skipModels: true,
    balanceInfo: after.ok ? after : before,
  })

  const healthSection = health.ok
    ? renderHealthSection(health.value)
    : [`**Model health check:** failed — ${health.error}`, loginSuggestion].join('\n')

  const cost = costLine(before, after)
  return [base, '', healthSection, '', cost].filter((part) => part !== undefined).join('\n')
}

/** Run a closure, turning any failure into a Result error. */
async function tryRun<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Fetch from the bridge; network failures become "no response from the proxy". */
async function bridgeFetch(bridge: Bridge, path: string, init?: RequestInit): Promise<Response> {
  return await fetch(`http://localhost:${bridge.port}${path}`, init)
}

/** The error detail from a bridge error response, or its status as fallback. */
async function bridgeError(res: Response): Promise<string> {
  const parsed = bridgeErrorSchema.safeParse(await res.json().catch(() => null))
  return (parsed.success ? parsed.data.error?.message : undefined) ?? `HTTP ${res.status}`
}

/** Bearer headers for bridge-internal calls, from the resolved API key. */
async function authHeaders({ getApiKey }: Bridge): Promise<Record<string, string>> {
  const apiKey = await getApiKey()
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

// 100,000 Grazie credits = 1 USD (from ai.grazie.utils.mpp.money.Credit.CREDITS_IN_DOLLAR)
const CREDITS_PER_USD = 100_000

function creditsToUsd(credits: number): number {
  return credits / CREDITS_PER_USD
}

function formatDollars(value: number): string {
  // Two decimals normally; keep showing digits when that would render as
  // $0.00, because probe costs are real money, just tiny.
  const fixed = value.toFixed(2)
  if (Number(fixed) === 0 && value !== 0) return `$${value.toFixed(4)}`
  return `$${fixed}`
}

/** The lines that need no network: everything the proxy already knows. */
function reportHeader({ port }: Bridge): string[] {
  return [`**Junie Bridge** ${PLUGIN_VERSION} — running on port ${port}`]
}

function fetchHealth(bridge: Bridge): Promise<Result<HealthResults>> {
  return tryRun(async () => {
    const res = await bridgeFetch(bridge, '/junie/test', { headers: await authHeaders(bridge) })
    if (!res.ok) throw new Error(await bridgeError(res))
    return parseResponse(healthResultsSchema, await res.json(), 'malformed health check response')
  })
}

function renderHealthSection({ results, totalMs }: HealthResults): string {
  const lines = []
  const okCount = results.filter((r) => r.ok).length
  lines.push(`**Model health check:** ${okCount}/${results.length} OK · ${(totalMs / 1000).toFixed(1)}s`)
  for (const r of results) {
    const mark = r.ok ? '✓' : '✗'
    const latency = `${(r.latencyMs / 1000).toFixed(1)}s`
    const detail = r.ok
      ? latency
      : `HTTP ${r.status} in ${latency}${r.error ? ` — ${r.error.split('\n')[0].slice(0, 120)}` : ''}`
    lines.push(`- ${mark} ${r.id} — ${detail}`)
  }
  return lines.join('\n')
}

async function buildReport(
  bridge: Bridge,
  opts?: { skipModels?: boolean; balanceInfo?: Result<BalanceSnapshot> },
): Promise<string> {
  const balance = opts?.balanceInfo ?? (await fetchBalance(bridge))
  // undefined in test mode; the health section lists the models instead
  const models = opts?.skipModels ? undefined : await fetchModels(bridge)

  const lines = reportHeader(bridge)
  lines.push('')

  if (balance.ok) {
    const { balanceLeft, balanceUnit, licenseType } = balance.value
    const money = makeAmountFormatter(balanceUnit)
    lines.push(`**Balance:** ${money(balanceLeft)} remaining`)

    if (licenseType) {
      lines.push('')
      lines.push(`**License type:** \`${licenseType}\``)
      if (licenseType === 'TRIAL') {
        lines.push(
          '*Unexpected license type? Junie may hand out free trial credits on top of your paid subscription.' +
            ' Once your free credits are spent your paid quota should display.*',
        )
      }
    }
  } else {
    lines.push(`**Balance:** unavailable — ${balance.error}`)
    lines.push(loginSuggestion)
  }

  if (models) {
    lines.push('')
    if (models.ok) {
      lines.push(`**Models** (${models.value.data.length}):`)
      for (const m of models.value.data) {
        lines.push(`- ${m.id}`)
      }
    } else {
      lines.push(`**Models:** unavailable — ${models.error}`)
      lines.push(loginSuggestion)
    }
  }

  return lines.join('\n')
}

/** `**Test cost:** $0.0002`; undefined only when a balance reading failed. */
function costLine(before: Result<BalanceSnapshot>, after: Result<BalanceSnapshot>): string | undefined {
  if (!before.ok || !after.ok) return undefined
  const spent = before.value.balanceLeft - after.value.balanceLeft
  const money = makeAmountFormatter(after.value.balanceUnit ?? before.value.balanceUnit)
  return `**Test cost:** ${money(spent)}`
}

function parseResponse<T>(schema: z.ZodType<T>, data: unknown, malformed: string): T {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new Error(`${malformed}:\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
