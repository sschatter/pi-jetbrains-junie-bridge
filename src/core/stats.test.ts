import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import {
  buildPlaceholderReport,
  buildReportFor,
  fetchBalance,
  fetchModels,
  makeAmountFormatter,
  type Bridge,
} from './stats'

const PORT = 4711
const bridge: Bridge = { port: PORT, getApiKey: () => Promise.resolve('test-key') }

const server = setupServer()

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const balanceEndpoint = `http://localhost:${PORT}/junie/balance`

describe('fetchBalance', () => {
  it('returns the snapshot on success', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.get(balanceEndpoint, ({ request }) => {
        seen['authorization'] = request.headers.get('authorization')
        return HttpResponse.json({ balanceLeft: 123, balanceUnit: 'CREDITS', licenseType: 'AIP' })
      }),
    )

    const snapshot = await fetchBalance(bridge)

    expect(snapshot).toEqual({ ok: true, value: { balanceLeft: 123, balanceUnit: 'CREDITS', licenseType: 'AIP' } })
    expect(seen['authorization']).toBe('Bearer test-key')
  })

  it('sends no Authorization header when no API key is resolved', async () => {
    const seen: Record<string, string | null> = {}
    server.use(
      http.get(balanceEndpoint, ({ request }) => {
        seen['authorization'] = request.headers.get('authorization')
        return HttpResponse.json({ balanceLeft: 0, balanceUnit: 'CREDITS' })
      }),
    )

    const snapshot = await fetchBalance({ port: PORT, getApiKey: () => Promise.resolve(undefined) })

    expect(snapshot.ok).toBe(true)
    expect(seen['authorization']).toBe(null)
  })

  it('carries the upstream error message on a non-OK response', async () => {
    server.use(
      http.get(balanceEndpoint, () => HttpResponse.json({ error: { message: 'token expired' } }, { status: 403 })),
    )

    expect(await fetchBalance(bridge)).toEqual({ ok: false, error: 'token expired' })
  })

  it('reports no response when the bridge is unreachable', async () => {
    // port with nothing listening: the connection itself fails, which
    // must surface as an error result, not a crash
    const deadBridge: Bridge = { port: 1, getApiKey: () => Promise.resolve('test-key') }

    expect(await fetchBalance(deadBridge)).toEqual({ ok: false, error: 'fetch failed' })
  })
})

describe('makeAmountFormatter', () => {
  it.each([
    { unit: 'CREDITS', value: 100_000, expected: '$1.00' },
    { unit: 'USD', value: 0.0012, expected: '$0.0012' },
    { unit: 'USD', value: 8.21, expected: '$8.21' },
    { unit: 'USD', value: NaN, expected: undefined },
    { unit: 'CREDITS', value: NaN, expected: undefined },
    { unit: 'CREDITS', value: 20, expected: '$0.0002' },
    { unit: 'CREDITS', value: undefined, expected: undefined },
  ])('formats $unit value $value as $expected', ({ unit, value, expected }) => {
    const money = makeAmountFormatter(unit)

    expect(money(value)).toBe(expected)
  })
})

describe('buildPlaceholderReport', () => {
  it.each([
    { isTest: true, name: 'test' },
    { isTest: false, name: 'plain' },
  ])('snapshot for the $name report', ({ isTest }) => {
    const report = buildPlaceholderReport(bridge, isTest)

    // scrub the version out; it changes with every release
    expect(scrubReport(report)).toMatchSnapshot()
  })
})

describe('buildReportFor: the final report', () => {
  const modelsEndpoint = `http://localhost:${PORT}/v1/models`
  const testEndpoint = `http://localhost:${PORT}/junie/test`

  const balanceSnapshot = (balanceLeft: number) =>
    HttpResponse.json({ balanceLeft, balanceUnit: 'CREDITS', licenseType: 'AIP' })

  const probeResults = {
    totalMs: 6100,
    results: [
      { id: 'claude-sonnet-5', ok: true, status: 200, latencyMs: 1000 },
      { id: 'openai-gpt-6-sol', ok: false, status: 429, latencyMs: 2400, error: 'quota gone' },
    ],
  }

  it('builds the plain report: header, balance, license, models', async () => {
    server.use(
      http.get(balanceEndpoint, () => balanceSnapshot(821_000)),
      http.get(modelsEndpoint, () => HttpResponse.json({ data: [{ id: 'claude-sonnet-5' }, { id: 'gemini-4-neon' }] })),
    )

    expect(scrubReport(await buildReportFor(bridge, false))).toMatchSnapshot()
  })

  it('builds the test report: health section and the probe cost', async () => {
    // the balance drops across the probes; the cost line makes that visible.
    // First fetchBalance call (before the probes) sees the higher value.
    let calls = 0
    server.use(
      http.get(balanceEndpoint, () => balanceSnapshot(calls++ === 0 ? 100_020 : 100_000)),
      http.get(testEndpoint, () => HttpResponse.json(probeResults)),
    )

    expect(scrubReport(await buildReportFor(bridge, true))).toMatchSnapshot()
  })

  it('builds the test report with balance becoming negative', async () => {
    // this can happen when the balance is suddenly larger than at the start
    // fall back to 0.00 in this case
    let calls = 0
    server.use(
      http.get(balanceEndpoint, () => balanceSnapshot(calls++ === 0 ? 100_000 : 200_000)),
      http.get(testEndpoint, () => HttpResponse.json(probeResults)),
    )

    expect(scrubReport(await buildReportFor(bridge, true))).toMatchSnapshot()
  })

  it('builds the test report with missing costs', async () => {
    server.use(
      http.get(balanceEndpoint, () => HttpResponse.json({ error: { message: 'token expired' } }, { status: 403 })),
      http.get(testEndpoint, () => HttpResponse.json(probeResults)),
    )

    expect(scrubReport(await buildReportFor(bridge, true))).toMatchSnapshot()
  })

  it('reports a failed health check with the bridge error', async () => {
    server.use(
      http.get(balanceEndpoint, () => balanceSnapshot(100_000)),
      http.get(testEndpoint, () => HttpResponse.json({ error: { message: 'probe failed' } }, { status: 500 })),
    )

    const report = await buildReportFor(bridge, true)

    expect(report).toContain('**Model health check:** failed — probe failed')
    expect(report).toContain('*If this persists, run /login to re-authenticate.*')
  })

  it('omits the error suffix when a failed probe has no error text', async () => {
    server.use(
      http.get(balanceEndpoint, () => balanceSnapshot(100_000)),
      http.get(testEndpoint, () =>
        HttpResponse.json({
          totalMs: 1000,
          results: [{ id: 'claude-sonnet-5', ok: false, status: 502, latencyMs: 1500 }],
        }),
      ),
    )

    const report = await buildReportFor(bridge, true)

    expect(report).toContain('- \u2717 claude-sonnet-5 \u2014 HTTP 502 in 1.5s')
    expect(report).not.toContain('HTTP 502 in 1.5s \u2014')
  })

  it('notes the login hint when the balance is unavailable', async () => {
    server.use(
      http.get(balanceEndpoint, () => HttpResponse.json({ error: { message: 'token expired' } }, { status: 403 })),
      http.get(modelsEndpoint, () => HttpResponse.json({ data: [{ id: 'claude-sonnet-5' }] })),
    )

    expect(scrubReport(await buildReportFor(bridge, false))).toMatchSnapshot()
  })

  it('renders the TRIAL license hint', async () => {
    server.use(
      http.get(balanceEndpoint, () =>
        HttpResponse.json({ balanceLeft: 50_000, balanceUnit: 'CREDITS', licenseType: 'TRIAL' }),
      ),
      http.get(modelsEndpoint, () => HttpResponse.json({ data: [] })),
    )

    expect(scrubReport(await buildReportFor(bridge, false))).toMatchSnapshot()
  })
})

describe('fetchModels', () => {
  const modelsEndpoint = `http://localhost:${PORT}/v1/models`

  it('returns the model list on success', async () => {
    server.use(http.get(modelsEndpoint, () => HttpResponse.json({ data: [{ id: 'claude-sonnet-5' }] })))

    expect(await fetchModels(bridge)).toEqual({ ok: true, value: { data: [{ id: 'claude-sonnet-5' }] } })
  })

  it('reports the status on a non-OK response', async () => {
    server.use(http.get(modelsEndpoint, () => new HttpResponse(null, { status: 500 })))

    expect(await fetchModels(bridge)).toEqual({ ok: false, error: 'HTTP 500' })
  })

  it('reports no response when the bridge is unreachable', async () => {
    const deadBridge: Bridge = { port: 1, getApiKey: () => Promise.resolve('test-key') }

    expect(await fetchModels(deadBridge)).toEqual({ ok: false, error: 'fetch failed' })
  })
})

describe('buildReportFor when the models list fails', () => {
  it('marks the models section as unavailable but keeps the balance', async () => {
    server.use(
      http.get(balanceEndpoint, () =>
        HttpResponse.json({ balanceLeft: 100_000, balanceUnit: 'CREDITS', licenseType: 'AIP' }),
      ),
      // non-OK models response: the section must disappear, not crash the report
      http.get(`http://localhost:${PORT}/v1/models`, () => new HttpResponse(null, { status: 500 })),
    )

    const report = await buildReportFor(bridge, false)

    expect(report.replace(/\d+\.\d+\.\d+/, '<version>')).toMatchSnapshot()
  })
})

describe('rejects a malformed response', () => {
  it.each([
    {
      name: 'balance',
      endpoint: balanceEndpoint,
      read: () => fetchBalance(bridge),
      prefix: 'malformed balance response:',
    },
    {
      name: 'models',
      endpoint: `http://localhost:${PORT}/v1/models`,
      read: () => fetchModels(bridge),
      prefix: 'malformed models response:',
    },
  ])('$name starts with the malformed label', async ({ endpoint, read, prefix }) => {
    server.use(http.get(endpoint, () => HttpResponse.json({})))

    expect(await read()).toEqual({ ok: false, error: startingWith(prefix) })
  })

  it('health check starts with the malformed label', async () => {
    server.use(
      http.get(balanceEndpoint, () => HttpResponse.json({ balanceLeft: 1, balanceUnit: 'CREDITS' })),
      http.get(`http://localhost:${PORT}/junie/test`, () => HttpResponse.json({})),
    )

    const report = await buildReportFor(bridge, true)
    const prefix = 'malformed health check response:'

    expect(report.slice(Math.max(0, report.indexOf(prefix)))).toEqual(startingWith(prefix))
  })

  function startingWith(prefix: string): string {
    return expect.stringMatching(`^${prefix}`) as string
  }
})

const scrubReport = (report: string) => report.replace(/\d+\.\d+\.\d+/, '<version>')
