import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { OAuthCredentials, OAuthLoginCallbacks } from '@earendil-works/pi-ai'
import { startServer } from './core/server'
import { junieLogin, junieRefreshToken } from './core/oauth'
import { buildProviderModels } from './core/models'
import { fetchBalance, makeAmountFormatter, buildReportFor, buildPlaceholderReport, type Bridge } from './core/stats'
import { showOverlay, createLiveReport } from './ui/overlay'

export default async function (pi: ExtensionAPI) {
  // Start proxy on ephemeral port (OS assigns a free port)
  const { server, port } = await startServer()

  // pi.ts is the adapter between pi's OAuth interface and the agnostic
  // login flow in core/oauth.ts.
  const oauth = {
    name: 'JetBrains Junie',
    login: (callbacks: OAuthLoginCallbacks) =>
      junieLogin({
        onAuth: (url) => callbacks.onAuth({ url }),
        signal: callbacks.signal,
      }),
    refreshToken: (cred: OAuthCredentials) => junieRefreshToken(cred),
    getApiKey: (cred: { access: string }) => cred.access,
  }

  // Single provider — OpenAI models inherit provider-level api/baseUrl,
  // Claude models override per-model (api + baseUrl).
  pi.registerProvider('junie', {
    name: 'JetBrains Junie',
    baseUrl: `http://localhost:${port}/v1`,
    api: 'openai-completions',
    authHeader: true,
    oauth,
    models: [
      ...buildProviderModels('openai', port),
      ...buildProviderModels('claude', port),
      ...buildProviderModels('grok', port),
      ...buildProviderModels('gemini', port),
    ],
  })

  // modelRegistry only lives on handler contexts, not on pi itself — capture
  // the first one seen; it survives session replacement (only ctx goes stale).
  let modelRegistry: ExtensionContext['modelRegistry'] | undefined
  const bridge: Bridge = {
    port,
    getApiKey: async () => modelRegistry?.getApiKeyForProvider('junie'),
  }

  // ── Status line ────────────────────────────────────────────────────────────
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
      ctx.ui.setStatus('junie', undefined) // sticky — leaving Junie must clear it
      return
    }

    // TODO: ugly. replace with zod
    const snap = await fetchBalance(bridge)
    if (!snap || typeof snap.balanceLeft !== 'number' || statusToken !== token) return
    try {
      startBalance ??= snap.balanceLeft
      const used = startBalance - snap.balanceLeft
      const money = makeAmountFormatter(snap.balanceUnit)
      ctx.ui.setStatus('junie', `Junie: ${money(snap.balanceLeft)} left · −${money(used)} this session`)
    } catch {
      // ctx is stale after session replacement/reload while the fetch was
      // in flight — the new instance owns the status line now, drop it.
    }
  }

  pi.on('session_start', (event, ctx) => {
    modelRegistry = ctx.modelRegistry
    // "this session" is a per-session delta, so a different session starts over
    if (event.reason !== 'startup' && event.reason !== 'reload') startBalance = undefined
    void syncStatus(ctx)
  })

  // Fires for /model, the model picker and restore — the only signal for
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

      // pi.sendMessage() would be simpler, but every custom message is converted
      // into a user message for the LLM (convertToLlm in pi's core/messages) —
      // the `display` flag only controls TUI rendering. A status dump has no
      // business in the context window, so it goes into a dismissible overlay
      // instead. Without a TUI (RPC/print mode) there is nothing to show it in,
      // so the message is the fallback rather than losing the output entirely.
      if (!ctx.hasUI) {
        pi.sendMessage({ customType: 'junie-status', content: await pending, display: true })
        return
      }

      const report = createLiveReport(buildPlaceholderReport(bridge, isTest))
      void pending.then((markdown) => report.set(markdown))

      await showOverlay(ctx, report)
    },
  })

  // Shutdown: close proxy when Pi exits
  pi.on('session_shutdown', () => {
    server.close()
  })
}
