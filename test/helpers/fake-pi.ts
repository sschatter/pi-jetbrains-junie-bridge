/**
 * Fake pi for testing extensions: ExtensionAPI and ExtensionContext test
 * doubles plus the running-extension handle. Upstream concerns (MSW,
 * balance responses) stay in the test files; this module is pi-only.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ModelSelectEvent,
  ProviderConfig,
  SessionShutdownEvent,
  SessionStartEvent,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { vi } from 'vitest'
import pi from '../../src/pi'

/** Recorded status lines: last value per key. */
export type StatusLog = Map<string, string | undefined>

/** The events pi.ts subscribes to; fired through the fake with real shapes. */
export type PiEvent = SessionStartEvent | ModelSelectEvent | TurnEndEvent | SessionShutdownEvent

export const junieModel = { provider: 'junie', id: 'claude-sonnet-5' }
export const otherModel = { provider: 'anthropic', id: 'claude-sonnet-5' }

type FakePi = {
  api: ExtensionAPI
  events: Map<string, Array<(event: PiEvent, ctx: ExtensionContext) => unknown>>
  providers: Map<string, ProviderConfig>
  commands: Map<string, { description: string; handler: (args?: string, ctx?: ExtensionContext) => Promise<void> }>
}

function createFakePi(): FakePi {
  const events: FakePi['events'] = new Map()
  const providers: FakePi['providers'] = new Map()
  const commands: FakePi['commands'] = new Map()
  const api = {
    on: (event: string, handler: (event: PiEvent, ctx: ExtensionContext) => unknown) => {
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
  mode?: ExtensionContext['mode']
  statuses?: StatusLog
  apiKey?: string
  ui?: Partial<ExtensionContext['ui']>
}): ExtensionContext {
  const statuses = overrides.statuses ?? new Map<string, string | undefined>()
  return {
    model: overrides.model,
    hasUI: overrides.hasUI ?? false,
    mode: overrides.mode ?? 'tui',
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

/** A captured overlay component: the object ctx.ui.custom's factory returned. */
export type OverlayComponent = {
  render: (width: number) => readonly string[]
  handleInput?: (data: string) => void
}

/** An ctx whose ui.custom captures the component instead of showing it.
 *  For testing components handed to ctx.ui.custom without a live TUI. */
export function createOverlayCapturingCtx(overrides: { theme?: unknown; statuses?: StatusLog }): {
  ctx: ExtensionCommandContext
  component: () => OverlayComponent
} {
  let component: OverlayComponent | undefined
  const requestRender = vi.fn()
  const ctx = createFakeCtx({
    statuses: overrides.statuses,
    ui: {
      custom: ((factory: (tui: never, theme: never, kb: never, done: (r: unknown) => void) => unknown) => {
        component = factory(
          { requestRender } as never,
          (overrides.theme ?? {}) as never,
          { matches: () => false } as never,
          () => {},
        ) as OverlayComponent
        return Promise.resolve()
      }) as unknown as ExtensionContext['ui']['custom'],
    },
  })
  return { ctx: ctx as unknown as ExtensionCommandContext, component: () => component! }
}

/** A registered model as pi.ts produces it; only the fields tests read. */
export type RegisteredModel = { id: string; baseUrl?: string }

export type Running = {
  pi: FakePi
  statuses: StatusLog
  /** Fire a pi event at the extension, with the real event payload shape. */
  fire: (event: PiEvent, ctx?: ExtensionContext) => void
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

  const fire = (event: PiEvent, ctx?: ExtensionContext) => {
    for (const handler of fake.events.get(event.type) ?? []) {
      handler(event, ctx!)
    }
  }

  return {
    pi: fake,
    statuses,
    fire,
    bridgePort,
    close: () => fire({ type: 'session_shutdown', reason: 'quit' }),
  }
}
