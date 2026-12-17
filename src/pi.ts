import type { ExtensionAPI, ExtensionContext, ProviderConfig } from '@earendil-works/pi-coding-agent'
import { startServer } from './core/server'
import { junieLogin, junieRefreshToken } from './core/oauth'
import { buildProviderModels } from './core/models'
import { type Bridge, buildPlaceholderReport, buildReportFor, fetchBalance, makeAmountFormatter } from './core/stats'
import { createLiveReport, showOverlay } from './ui/overlay'

/** pi's OAuth provider contract; the adapter fills the required members. */
export type JunieOAuth = NonNullable<ProviderConfig['oauth']>

export default async function (pi: ExtensionAPI) {
  // Start proxy on ephemeral port (OS assigns a free port)
  const { server, port } = await startServer()

  // pi.ts is the adapter between pi's OAuth interface and the agnostic
  // login flow in core/oauth.ts.
  const oauth: JunieOAuth = {
    name: 'JetBrains Junie',
    login: (callbacks) =>
      junieLogin({
        onAuth: (url) => callbacks.onAuth({ url }),
        signal: callbacks.signal,
      }),
    refreshToken: (cred, signal) => junieRefreshToken(cred, signal),
    getApiKey: (cred) => cred.access,
  }

  // Every model family carries its own api + baseUrl; the routes they speak
  // are too different for a meaningful provider-level default.
  pi.registerProvider('junie', {
    name: 'JetBrains Junie',
    authHeader: true,
    oauth,
    models: [
      ...buildProviderModels('openai', port),
      ...buildProviderModels('claude', port),
      ...buildProviderModels('grok', port),
      ...buildProviderModels('gemini', port),
    ],
  })

  // modelRegistry only lives on handler contexts, not on pi itself: capture
  // the first one seen; it survives session replacement (only ctx goes stale).
  let modelRegistry: ExtensionContext['modelRegistry'] | undefined
  const bridge: Bridge = {
    port,
    getApiKey: async () => modelRegistry?.getApiKeyForProvider('junie'),
  }

  // Handlers fire-and-forget syncStatus so the model picker is not blocked on
  // Grazie. A fresh {} token per sync means only the latest run may apply;
  // older in-flight fetches still finish but their result is dropped.
  let statusToken: object | undefined
  let startBalance: number | undefined

  /** The status line only makes sense while a Junie model is doing the work. */
  function isJunieModel(model: { provider?: string } | undefined): boolean {
    return model?.provider === 'junie'
  }

  async function syncStatus(ctx: ExtensionContext, model = ctx.model) {
    const token = {}
    statusToken = token

    if (!isJunieModel(model)) {
      ctx.ui.setStatus('junie', undefined) // sticky: leaving Junie must clear it
      return
    }

    const snap = await fetchBalance(bridge)
    if (!snap.ok || statusToken !== token) return
    try {
      startBalance ??= snap.value.balanceLeft
      let used = startBalance - snap.value.balanceLeft
      // prevent weird effects when the balance goes up
      if (used < 0) {
        startBalance = snap.value.balanceLeft
        used = 0
      }
      const money = makeAmountFormatter(snap.value.balanceUnit)
      ctx.ui.setStatus('junie', `Junie: ${money(snap.value.balanceLeft)} left · −${money(used)} this session`)
    } catch {
      // ctx is stale after session replacement/reload while the fetch was
      // in flight; the new instance owns the status line now, drop it.
    }
  }

  pi.on('session_start', (event, ctx) => {
    modelRegistry = ctx.modelRegistry
    // "this session" is a per-session delta, so a different session starts over
    if (event.reason !== 'startup' && event.reason !== 'reload') startBalance = undefined
    void syncStatus(ctx)
  })

  // Fires for /model, the model picker and restore: the only signal for
  // switching to or away from Junie.
  pi.on('model_select', (event, ctx) => {
    void syncStatus(ctx, event.model)
  })

  pi.on('turn_end', (_event, ctx) => {
    void syncStatus(ctx)
  })

  // /junie command for debugging and status; "test" arg probes every model live
  pi.registerCommand('junie', {
    description: 'Show Junie proxy status, balance, and connectivity info (/junie test probes all models)',
    async handler(args, ctx) {
      const isTest = args?.trim() === 'test'
      // noinspection ES6MissingAwait - intentionally, we replace the content when it is ready
      const pending = buildReportFor(bridge, isTest)

      if (!ctx.hasUI) {
        process.stdout.write(`${await pending}\n`)
        return
      }

      if (ctx.mode !== 'tui') {
        ctx.ui.notify(await pending, 'info')
        return
      }

      const report = createLiveReport(buildPlaceholderReport(bridge, isTest))
      void pending.then((markdown) => report.set(markdown)).finally(() => void syncStatus(ctx))

      await showOverlay(ctx, report)
    },
  })

  // Shutdown: close proxy when Pi exits
  pi.on('session_shutdown', () => {
    server.close()
  })
}
