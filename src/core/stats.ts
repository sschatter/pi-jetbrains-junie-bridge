import pkg from '../../package.json'

const { version: PLUGIN_VERSION } = pkg

/** Resolves the current Junie API key — supplied by the caller, so this module
 *  stays agnostic of how pi stores credentials. */
export type ApiKeyResolver = () => Promise<string | undefined>

export type BalanceSnapshot = {
  balanceLeft: number
  balanceUnit: unknown
  licenseType?: string
  error?: { message: string }
}

/** Everything the stats functions need to reach the bridge — explicit, so
 *  each function is testable in isolation with a stub. */
export type Bridge = { port: number; getApiKey: ApiKeyResolver }

/** Bearer headers for bridge-internal calls, from the resolved API key. */
export async function authHeaders({ getApiKey }: Bridge): Promise<Record<string, string>> {
  const apiKey = await getApiKey()
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

// 100,000 Grazie credits = 1 USD (from ai.grazie.utils.mpp.money.Credit.CREDITS_IN_DOLLAR)
const CREDITS_PER_USD = 100_000

export function creditsToUsd(credits: number): number {
  return credits / CREDITS_PER_USD
}

export function formatDollars(value: number): string {
  return `$${value.toFixed(2)}`
}

/** Grazie reports credits; /auth/test reports plain USD for some licence types. */
export function makeAmountFormatter(balanceUnit: unknown) {
  const isCredits = balanceUnit === 'CREDITS'
  return (value: number | undefined): string | undefined =>
    typeof value === 'number' && Number.isFinite(value)
      ? formatDollars(isCredits ? creditsToUsd(value) : value)
      : undefined
}

/** Balance snapshot from the bridge (or null) — shared by the status line
 *  in pi.ts, the /junie report and the test command's before/after readings. */
export async function fetchBalance(bridge: Bridge): Promise<BalanceSnapshot | null> {
  try {
    const res = await fetch(`http://localhost:${bridge.port}/junie/balance`, {
      headers: await authHeaders(bridge),
    })
    if (!res.ok) return null
    return (await res.json()) as BalanceSnapshot
  } catch {
    return null // best-effort — don't spam errors for a status line
  }
}

/** The lines that need no network — everything the proxy already knows. */
export function reportHeader({ port }: Bridge): string[] {
  return [`**Junie Bridge** ${PLUGIN_VERSION} — running on port ${port}`]
}

type ModelsResponse = { data?: Array<{ id: string }> }

export async function buildReport(
  bridge: Bridge,
  opts?: { skipModels?: boolean; balanceInfo?: BalanceSnapshot | null },
): Promise<string> {
  try {
    const modelsRes = opts?.skipModels ? null : await fetch(`http://localhost:${bridge.port}/v1/models`)
    const modelsInfo = modelsRes && modelsRes.ok ? ((await modelsRes.json().catch(() => null)) as ModelsResponse) : null

    const balanceInfo = opts?.balanceInfo ?? (await fetchBalance(bridge))

    const lines = reportHeader(bridge)
    lines.push('')

    if (balanceInfo?.balanceLeft != null) {
      const money = makeAmountFormatter(balanceInfo.balanceUnit)
      lines.push(`**Balance:** ${money(balanceInfo.balanceLeft)} remaining`)

      if (balanceInfo.licenseType) {
        lines.push('')
        lines.push(`**License type:** \`${balanceInfo.licenseType}\``)
        if (balanceInfo.licenseType === 'TRIAL') {
          lines.push(
            '*Unexpected license type? Junie may hand out free trial credits on top of your paid subscription.' +
              ' Once your free credits are spent your paid quota should display.*',
          )
        }
      }
    } else {
      const reason = balanceInfo?.error?.message ?? 'no response from the proxy'
      lines.push(`**Balance:** unavailable — ${reason}`)
      lines.push('*If this persists, run /login to re-authenticate.*')
    }

    if (modelsInfo?.data) {
      lines.push('')
      lines.push(`**Models** (${modelsInfo.data.length}):`)
      for (const m of modelsInfo.data) {
        lines.push(`- ${m.id}`)
      }
    }

    return lines.join('\n')
  } catch (e) {
    return [...reportHeader(bridge), '', `**Error:** ${e instanceof Error ? e.message : String(e)}`].join('\n')
  }
}

/** `**Test cost:** $0.001` — only when both readings succeeded and the
 *  probes actually consumed something. */
export function costLine(before: BalanceSnapshot | null, after: BalanceSnapshot | null): string | undefined {
  if (before?.balanceLeft == null || after?.balanceLeft == null) return undefined
  const spent = before.balanceLeft - after.balanceLeft
  if (spent <= 0) return undefined
  const money = makeAmountFormatter(after.balanceUnit ?? before.balanceUnit)
  return `**Test cost:** ${money(spent)}`
}

export async function buildHealthSection(bridge: Bridge): Promise<string> {
  try {
    const res = await fetch(`http://localhost:${bridge.port}/junie/test`, {
      headers: await authHeaders(bridge),
    })
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as {
        error?: { message?: string }
      } | null
      return [
        `**Model health check:** failed — ${err?.error?.message ?? `HTTP ${res.status}`}`,
        '*If this persists, run /login to re-authenticate.*',
      ].join('\n')
    }

    const { results, totalMs } = (await res.json()) as {
      results: Array<{ id: string; ok: boolean; status: number; latencyMs: number; error?: string }>
      totalMs: number
    }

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
  } catch (e) {
    return `**Model health check:** error — ${e instanceof Error ? e.message : String(e)}`
  }
}

/** The overlay opens on these local facts while the network calls fill in —
 *  the balance round-trip takes a second or two and would make the command
 *  feel stuck if the overlay waited for it. */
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

/** The report for the /junie command — `test` probes every model live. */
export function buildReportFor(bridge: Bridge, isTest: boolean): Promise<string> {
  return isTest ? buildTestReport(bridge) : buildReport(bridge)
}

export async function buildTestReport(bridge: Bridge): Promise<string> {
  // In test mode the health check subsumes the plain model list — it shows
  // every model AND whether it answers — so buildReport skips that section.
  // The balance is read before and after the probes: they cost credits, so a
  // single concurrent reading would be neither pre- nor post-test — and the
  // delta makes the "costs a few credits" caveat concrete.
  const before = await fetchBalance(bridge)
  const testSection = await buildHealthSection(bridge)
  const after = await fetchBalance(bridge)

  const base = await buildReport(bridge, {
    skipModels: true,
    balanceInfo: after ?? before,
  })
  return [base, '', testSection, '', costLine(before, after)].filter(Boolean).join('\n')
}
