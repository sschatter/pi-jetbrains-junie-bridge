# pi-jetbrains-junie-bridge

A [Pi](https://pi.dev/) extension that lets you use [JetBrains Junie](https://junie.jetbrains.com/) as the AI backend for the Pi coding agent, using your existing Junie subscription.

## Install

```bash
pi install npm:pi-jetbrains-junie-bridge
```

Then inside `pi` run the `/login` command. Select `Use a subscription` and then `JetBrains Junie` to authenticate.

Once authenticated, run `/model` to select a model provided by the junie bridge.

## Features

- **OAuth login**: browser-based JetBrains authentication with automatic token refresh
- **Balance tracking**: session cost and remaining balance shown in Pi's status line (see footer) while a Junie model is selected
  ![Screnshot showcasing balance tracking](./docs/balance_tracking.png)
- **`/junie` command**: check proxy status, balance, and available models from within Pi; `/junie test` probes every model with a minimal live prompt (costs a few credits)
  ![Screnshot showcasing the `junie` command](./docs/junie_command.png)
- **Automatic context compaction**: when a conversation outgrows the model's context
  window, Pi compacts it and retries instead of failing. This works out of the box for
  all four model families: the bridge passes the backend's original overflow error
  through unchanged, so Pi's built-in detection recognises it (verified live against
  Claude, OpenAI, Grok and Gemini).

## Available Models

Anthropic (Claude), OpenAI, xAI (Grok) and Google (Gemini) models are supported. The reasoning effort is adjustable in Pi.

The list below is mostly in sync with the models Junie itself offers, as published at <https://llm24.net/llm/junie.txt>.

**Anthropic:**

- `claude-sonnet-5`
- `claude-sonnet-5-5`
- `claude-haiku-5-5`
- `claude-opus-5`
- `claude-opus-5-5`
- `claude-fable-5-1`
- `claude-fable-5-2`

**OpenAI:**

- `openai-gpt-5-6-luna`
- `openai-gpt-5-6-terra`
- `openai-gpt-5-6-sol`
- `openai-gpt-6-astra`
- `openai-gpt-6-luna`
- `openai-gpt-6-sol`
- `openai-gpt-6-1-sol`
- `openai-gpt-6-1-terra`

**xAI:**

- `grok-4-6`
- `grok-4-7`

**Google:**

- `gemini-3.7-flash`
- `gemini-3.8-flash`
- `gemini-4-argon`
- `gemini-4-carbon`
- `gemini-4-hydrogen`
- `gemini-4-neon`

Missing models:

- **`junie-lite`**: the free tier is no longer reachable with a subscription OAuth token: it uses gpt6-luna internally, but calling it still consumes paid tokens.
- **`deepseek-v4-flash`**: not implemented yet. JetBrains routes DeepSeek through a different backend (AliCloud), and every path/header combination tried so far is rejected by the Grazie gateway for subscription OAuth tokens.
- **`kimi-k2.5`, `muse-spark-1.x`**: listed on llm24.net but gated to internal/EAP licences; every route tried answers 400/404.
- older versions of models, such as `claude-sonnet-4.6` deliberately left out. If you need them, pin an older version of the bridge.

## Proxy Support

The extension respects the standard `HTTPS_PROXY` / `HTTP_PROXY` environment variables. This is useful in corporate environments where internet access is only available through a proxy.

All outgoing requests to JetBrains (OAuth and Grazie backend) are routed through the configured proxy. Local traffic between Pi and the bridge stays direct.

```bash
# Example
export NODE_USE_ENV_PROXY=1
export HTTPS_PROXY=http://proxy.corp.example.com:8080
```

You can verify the active proxy with the `/junie` command inside Pi.

## Requirements

- Node.js 22+
- A [JetBrains Junie subscription](https://junie.jetbrains.com/)

## How It Works

The extension starts a local proxy server that translates between Pi and JetBrains' Grazie backend. On first use, you'll authenticate via JetBrains OAuth (browser-based PKCE flow).

```
┌─────────┐     ┌──────────────┐     ┌──────────────┐
│   Pi    │────>│  pi-junie    │────>│ Junie/Grazie │
│ agent   │     │  local proxy │     │   backend    │
└─────────┘     └──────────────┘     └──────────────┘
```

- OpenAI models (`openai-gpt-*`) are forwarded via `/v1/responses` (OpenAI Responses API) so reasoning effort works together with tool calls
- Anthropic models (`claude-*`) are forwarded via `/v1/messages`
- Grok models (`grok-*`) use the same Responses API, with the routing header that Junie uses for xAI
- Gemini models (`gemini-*`) are forwarded to the Vertex-style `generateContent` endpoint
- The proxy runs on an ephemeral port and shuts down when Pi exits

### Code layout

```
index.ts               entry point: re-exports src/pi.ts
src/
  pi.ts                plugin wiring: provider registration, OAuth adapter,
                       status line, event handlers, /junie command
  core/
    errors.ts          shared failure text: cause-chain messages, upstream
                       error bodies, and Result for fallible calls; no I/O
    server.ts          the proxy's HTTP surface: routing, auth guard, JSON/SSE
                       piping, error rendering; no Grazie knowledge
    grazie-api.ts      the Junie/Grazie client: model-ID mapping, per-family
                       headers, payload sanitization, chat forwarding, balance
                       lookup and model probes (no HTTP-server imports)
    models.ts          Grazie model catalogue and per-family routing rules
                       (pi's types only, to describe the model config)
    oauth.ts           JetBrains PKCE login + token refresh; pi.ts adapts
                       LoginHandle/Credentials to pi's OAuth API
    stats.ts           bridge statistics: balance, model list, health checks,
                       report text; takes a Bridge handle (port + API-key
                       resolver)
  ui/
    overlay.ts         dismissible overlay widget: markdown rendering, scrolling,
                       live-updating report state
```

The `core/` modules have no runtime dependency on pi. They take their
environment (port, credentials, callbacks) as explicit parameters; `errors.ts`
does not do I/O at all. At most they borrow pi's types to describe what they produce
(`models.ts` returns pi's `ProviderModelConfig[]`); types vanish at runtime,
so the modules still load and test standalone. `pi.ts` is the only file that
touches pi's extension API and translates between the two.

## Disclaimer

This extension includes a proxy server reverse-engineered from the official [JetBrains Junie CLI](https://github.com/JetBrains/junie).
It is not officially supported by JetBrains. Use it in accordance with the [JetBrains AI Service Terms of Service](https://www.jetbrains.com/legal/docs/toolbox/ai-service-terms/).

## License

MIT
