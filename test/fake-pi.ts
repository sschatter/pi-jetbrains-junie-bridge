/**
 * Fake pi for testing extensions: ExtensionAPI and ExtensionContext test
 * doubles plus the running-extension handle. Upstream concerns (MSW,
 * balance responses) stay in the test files; this module is pi-only.
 */
import type { ExtensionAPI, ExtensionContext, ProviderConfig } from '@earendil-works/pi-coding-agent'
import { vi } from 'vitest'
import pi from '../src/pi'

/** Recorded status lines: last value per key. */
export type StatusLog = Map<string, string | undefined>

type FakePi = {
  api: ExtensionAPI
  events: Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>
  providers: Map<string, ProviderConfig>
  commands: Map<string, { description: string; handler: (args?: string, ctx?: ExtensionContext) => Promise<void> }>
}

function createFakePi(): FakePi {
  const events: FakePi['events'] = new Map()
  const providers: FakePi['providers'] = new Map()
  const commands: FakePi['commands'] = new Map()
  const api = {
    on: (event: string, handler: (event: never, ctx: ExtensionContext) => unknown) => {
      const list = events.get(event) ?? []
      list.push(handler)
      events.set(event, list)
    },
    registerProvider: (name: string, config: ProviderConfig) => {
      providers.set(name, config)
    },
    registerCommand: (name: string, options: { description: string; handler: () => Promise<void> }) => {
      commands.set(name, options)
    },
  } as unknown as ExtensionAPI
  return { api, events, providers, commands }
}

/** Minimal fake ExtensionContext; anything tests do not exercise stays inert. */
export function createFakeCtx(overrides: {
  model?: { provider?: string }
  hasUI?: boolean
  statuses?: StatusLog
  apiKey?: string
  ui?: Partial<ExtensionContext['ui']>
}): ExtensionContext {
  const statuses = overrides.statuses ?? new Map<string, string | undefined>()
  return {
    model: overrides.model,
    hasUI: overrides.hasUI ?? false,
    modelRegistry: {
      getApiKeyForProvider: (provider: string) => Promise.resolve(provider === 'junie' ? overrides.apiKey : undefined),
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text)
      },
      ...overrides.ui,
    },
  } as unknown as ExtensionContext
}

/** A registered model as pi.ts produces it; only the fields tests read. */
export type RegisteredModel = { id: string; baseUrl?: string }

export type Running = {
  pi: FakePi
  statuses: StatusLog
  fireSync: (event: string, payload?: unknown, ctx?: ExtensionContext) => void
  /** The port the extension's bridge listens on. */
  bridgePort: number
  close: () => void
}

/** Instantiate the extension; the bridge runs until close(). */
export async function startExtension(): Promise<Running> {
  const fake = createFakePi()
  await pi(fake.api)

  const models = fake.providers.get('junie')!.models as RegisteredModel[] | undefined
  const withUrl = models?.find((m) => m.baseUrl)?.baseUrl ?? ''
  const bridgePort = Number(/:(\d+)/.exec(withUrl)![1])

  const statuses: StatusLog = new Map()

  const fireSync = (event: string, payload?: unknown, ctx?: ExtensionContext) => {
    for (const handler of fake.events.get(event) ?? []) {
      ;(handler as (e: unknown, c: ExtensionContext) => unknown)(payload, ctx!)
    }
  }

  return {
    pi: fake,
    statuses,
    fireSync,
    bridgePort,
    close: () => fireSync('session_shutdown', { type: 'session_shutdown' }),
  }
}

/** Await a fire-and-forget condition; polls until it holds. */
export const waitFor = vi.waitFor
