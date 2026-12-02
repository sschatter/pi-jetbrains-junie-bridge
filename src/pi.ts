import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {startServer} from "./core/server";
import {junieLogin, junieRefreshToken} from "./core/oauth";
import {buildProviderModels} from "./core/models";
import pkg from "../package.json";

const {version: PLUGIN_VERSION} = pkg;

/** A run of text with one style — styling is applied after wrapping, so that
 *  the ANSI escapes never confuse the width arithmetic. */
type Span = { text: string; color?: ThemeColor; bold?: boolean; italic?: boolean };

function styleSpan({text, color, bold, italic}: Span, theme: Theme): string {
  let styled = text;
  if (bold) styled = theme.bold(styled);
  if (italic) styled = theme.italic(styled);
  if (color) styled = theme.fg(color, styled);
  return styled;
}

/** Word-wrap styled spans, keeping each word's style intact. */
function wrapSpans(spans: Span[], width: number, indent: string, theme: Theme): string[] {
  const words = spans.flatMap((span) =>
    span.text.split(/\s+/).filter(Boolean).map((text) => ({...span, text})),
  );

  const lines: string[] = [];
  let current: Span[] = [];
  let length = 0;
  const flush = (continuation: string) => {
    if (current.length > 0) lines.push(continuation + current.map((s) => styleSpan(s, theme)).join(" "));
    current = [];
    length = 0;
  };

  for (const word of words) {
    const added = length === 0 ? word.text.length : length + 1 + word.text.length;
    if (length > 0 && added > width) flush(lines.length === 0 ? indent : `${indent}  `);
    current.push(word);
    length = length === 0 ? word.text.length : added;
  }
  flush(lines.length === 0 ? indent : `${indent}  `);

  return lines.length > 0 ? lines : [""];
}

/**
 * Colour a value word by word — never inside a word, so that "−$2.14" survives
 * wrapping in one piece. Money is highlighted, and `backticks` mark a value
 * worth picking out (the license type), which keeps the decision in the report
 * text instead of teaching the renderer about content.
 */
function valueSpans(text: string, color: ThemeColor): Span[] {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      if (word.startsWith("`") && word.endsWith("`")) {
        return {text: word.slice(1, -1), color: "warning" as ThemeColor, bold: true};
      }
      return {text: word.replaceAll("`", ""), color: /\$\d/.test(word) ? ("success" as ThemeColor) : color};
    });
}

/**
 * Escape, in every encoding a terminal may use for it.
 *
 * A bare "\x1b" only arrives in legacy mode. With the Kitty keyboard protocol
 * (which iTerm2 negotiates) Escape is `CSI 27 u` — optionally carrying
 * modifier and event-type fields — and xterm's modifyOtherKeys mode sends
 * `CSI 27 ; <mod> ; 27 ~` instead. Matching only "\x1b" misses both.
 * pi-tui's `matchesKey` handles all of this, but importing it is not an
 * option (see showOverlay below).
 */
function isEscapeKey(data: string): boolean {
  if (data === "\x1b") return true;

  // CSI u: \x1b[<codepoint>[:alternates][;<mod>[:<event>]]u — 27 = Escape
  const csiU = data.match(/^\x1b\[(\d+)(?::\d*)*(?:;\d+(?::\d+)?)?u$/);
  if (csiU) return csiU[1] === "27";

  // modifyOtherKeys: \x1b[27;<mod>;<codepoint>~
  return /^\x1b\[27;\d+;27~$/.test(data);
}

/** Enter, in legacy (\r or \n) and Kitty (`CSI 13 u`) encodings. */
function isEnterKey(data: string): boolean {
  if (data === "\r" || data === "\n") return true;
  const csiU = data.match(/^\x1b\[(\d+)(?::\d*)*(?:;\d+(?::\d+)?)?u$/);
  return csiU?.[1] === "13";
}

// Arrow keys with optional CSI parameters (the Kitty protocol adds modifier and
// event fields), plus the vi-style aliases and space.
const SCROLL_KEY_RE = /\x1b\[([\d;:]*)([AB])|([kj ])/g;

/**
 * Lines to scroll for an input chunk: negative is up, 0 means "not a scroll key".
 *
 * Holding a key down repeats it faster than the TUI hands over chunks, so one
 * chunk can carry several presses — counting them all keeps a held arrow
 * scrolling smoothly instead of moving a single line per chunk.
 */
function scrollStep(data: string): number {
  let step = 0;
  SCROLL_KEY_RE.lastIndex = 0;
  for (let m = SCROLL_KEY_RE.exec(data); m; m = SCROLL_KEY_RE.exec(data)) {
    // Kitty key-release events (event type 3) would otherwise count twice.
    if (m[1] && m[1].endsWith(":3")) continue;
    switch (m[2] ?? m[3]) {
      case "A":
      case "k":
        step -= 1;
        break;
      case "B":
      case "j":
        step += 1;
        break;
      case " ":
        step += 10;
        break;
    }
  }
  return step;
}

/**
 * Render one line of the report's markdown subset — `**Label:** value`,
 * whole-line `*italics*` for hints, `- ` bullets and `` `code` `` — giving
 * labels, values and amounts distinct colours.
 */
function renderReportLine(raw: string, width: number, theme: Theme): string[] {
  const plain = raw;
  if (!plain.trim()) return [""];

  const indent = plain.startsWith("- ") ? "   " : " ";
  const available = width - indent.length - 2;

  // Hint text: "*…*"
  if (/^\*[^*].*\*$/.test(plain)) {
    return wrapSpans([{text: plain.slice(1, -1), color: "dim", italic: true}], available, indent, theme);
  }

  // Bullet: "- Tariff: $50.31 of $70.00" or a plain item like "- claude-opus-5"
  if (plain.startsWith("- ")) {
    const [, key, rest] = plain.slice(2).match(/^([^:]+:)?\s*(.*)$/s) ?? [];
    const spans: Span[] = [{text: "-", color: "dim"}];
    if (key) spans.push({text: key, color: "muted"});
    // A bullet without a label carries the content itself, so it stays readable
    spans.push(...valueSpans(rest ?? "", key ? "muted" : "text"));
    return wrapSpans(spans, available, indent, theme);
  }

  // Heading with a label: "**Balance:** $5.00 remaining"
  const labelled = plain.match(/^\*\*(.+?)\*\*\s*(.*)$/s);
  if (labelled) {
    const [, label, rest] = labelled;
    return wrapSpans(
      [{text: label, color: "accent", bold: true}, ...valueSpans(rest, "muted")],
      available,
      indent,
      theme,
    );
  }

  // Plain body text (the model list) — full contrast, it is meant to be read
  return wrapSpans(valueSpans(plain, "text"), available, indent, theme);
}

export default async function (pi: ExtensionAPI) {
  // Start proxy on ephemeral port (OS assigns a free port)
  const {server, port} = await startServer();

  const oauth = {
    name: "JetBrains Junie",
    login: junieLogin,
    refreshToken: junieRefreshToken,
    getApiKey: (cred: { access: string }) => cred.access,
  };

  // Single provider — OpenAI models inherit provider-level api/baseUrl,
  // Claude models override per-model (api + baseUrl).
  pi.registerProvider("junie", {
    name: "JetBrains Junie",
    baseUrl: `http://localhost:${port}/v1`,
    api: "openai-completions",
    authHeader: true,
    oauth,
    models: [
      ...buildProviderModels("openai", port),
      ...buildProviderModels("claude", port),
      ...buildProviderModels("grok", port),
      ...buildProviderModels("gemini", port),
    ],
  });

  // Balance tracking after each turn
  let startBalance: number | undefined;

  // 100,000 Grazie credits = 1 USD (from ai.grazie.utils.mpp.money.Credit.CREDITS_IN_DOLLAR)
  const CREDITS_PER_USD = 100_000;

  function creditsToUsd(credits: number): number {
    return credits / CREDITS_PER_USD;
  }

  function formatDollars(value: number): string {
    return `$${value.toFixed(2)}`;
  }

  function formatDate(ms: number | undefined): string | undefined {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
    return new Date(ms).toISOString().slice(0, 10);
  }

  /** Grazie reports credits; /auth/test reports plain USD for some licence types. */
  function makeAmountFormatter(balanceUnit: unknown) {
    const isCredits = balanceUnit === "CREDITS";
    return (value: number | undefined): string | undefined =>
      typeof value === "number" && Number.isFinite(value)
        ? formatDollars(isCredits ? creditsToUsd(value) : value)
        : undefined;
  }

  /** The status line only makes sense while a Junie model is doing the work. */
  function isJunieModel(model: { provider?: string } | undefined): boolean {
    return model?.provider === "junie";
  }

  // Handlers fire-and-forget syncStatus so the model picker is not blocked on
  // Grazie. A fresh {} token per sync means only the latest run may apply;
  // older in-flight fetches still finish but their result is dropped.
  let statusToken: object | undefined;

  type BalanceSnapshot = {
    balanceLeft: number;
    balanceUnit: unknown;
    licenseType?: string;
    error?: { message: string };
  };

  /** Bearer headers for bridge-internal calls — resolved from the provider key,
   *  like fetchBalance. */
  async function authHeaders(ctx: ExtensionContext): Promise<Record<string, string>> {
    const apiKey = await ctx.modelRegistry.getApiKeyForProvider("junie");
    return apiKey ? {Authorization: `Bearer ${apiKey}`} : {};
  }

  /** Balance snapshot from the bridge (or null) — shared by the status line,
   *  the /junie report and the test command's before/after readings. */
  async function fetchBalance(ctx: ExtensionContext): Promise<BalanceSnapshot | null> {
    try {
      const res = await fetch(`http://localhost:${port}/junie/balance`, {
        headers: await authHeaders(ctx),
      });
      if (!res.ok) return null;
      return await res.json() as BalanceSnapshot;
    } catch {
      return null; // best-effort — don't spam errors for a status line
    }
  }

  function applyBalanceStatus(ctx: ExtensionContext, {balanceLeft, balanceUnit}: BalanceSnapshot) {
    startBalance ??= balanceLeft;
    const used = startBalance - balanceLeft;
    const money = makeAmountFormatter(balanceUnit);
    ctx.ui.setStatus(
      "junie",
      `Junie: ${money(balanceLeft)} left · −${money(used)} this session`,
    );
  }

  /** A status set with setStatus() is sticky, so leaving Junie has to clear it. */
  function clearStatus(ctx: ExtensionContext) {
    ctx.ui.setStatus("junie", undefined);
  }

  async function syncStatus(ctx: ExtensionContext, model = ctx.model) {
    const token = {};
    statusToken = token;

    if (!isJunieModel(model)) {
      clearStatus(ctx);
      return;
    }

    const snap = await fetchBalance(ctx);
    if (!snap || typeof snap.balanceLeft !== "number" || statusToken !== token) return;
    try {
      applyBalanceStatus(ctx, snap);
    } catch {
      // ctx is stale after session replacement/reload while the fetch was
      // in flight — the new instance owns the status line now, drop it.
    }
  }

  pi.on("session_start", (event, ctx) => {
    // "this session" is a per-session delta, so a different session starts over
    if (event.reason !== "startup" && event.reason !== "reload") startBalance = undefined;
    void syncStatus(ctx);
  });

  // Fires for /model, the model picker and restore — the only signal for
  // switching to or away from Junie.
  pi.on("model_select", (event, ctx) => {
    void syncStatus(ctx, event.model);
  });

  pi.on("turn_end", (_event, ctx) => {
    void syncStatus(ctx);
  });

  /**
   * Report text that can be replaced while the overlay is already on screen,
   * so the balance round-trip does not have to be awaited before showing
   * anything.
   */
  function createLiveReport(initial: string) {
    let markdown = initial;
    let requestRender: (() => void) | undefined;

    return {
      get markdown() {
        return markdown;
      },
      set(next: string) {
        markdown = next;
        requestRender?.();
      },
      /** Called by the overlay once — and cleared again when it closes, so a
       *  late arriving response cannot poke a component that is already gone. */
      bind(render: (() => void) | undefined) {
        requestRender = render;
      },
    };
  }

  type LiveReport = ReturnType<typeof createLiveReport>;

  /** Show a report in a dismissible overlay, outside the conversation. */
  async function showOverlay(ctx: ExtensionCommandContext, report: LiveReport) {
    // Rendered by hand rather than with pi-tui's Markdown component: pi-tui
    // lives in pi's own nested node_modules and is not resolvable from an
    // installed extension, so importing it would break at runtime.
    await ctx.ui.custom((tui, theme, _keybindings, done) => {
      report.bind(() => tui.requestRender());

      // The TUI does not clip a component to the terminal — anything too tall
      // just pushes the conversation off-screen. So the report scrolls itself.
      let offset = 0;

      return {
        render(width: number) {
          const inner = Math.max(20, width - 2);
          const body = report.markdown.split("\n").flatMap((raw) => renderReportLine(raw, inner, theme));

          const viewport = Math.max(5, (process.stdout.rows ?? 24) - 10);
          const maxOffset = Math.max(0, body.length - viewport);
          offset = Math.min(offset, maxOffset);

          const rule = theme.fg("accent", "─".repeat(width));
          const hint = maxOffset > 0
            ? ` ↑/↓ to scroll (${offset + 1}-${Math.min(offset + viewport, body.length)} of ${body.length}) · Enter/Esc to close`
            : " Press Enter or Esc to close";

          return [rule, ...body.slice(offset, offset + viewport), theme.fg("dim", hint), rule];
        },
        invalidate() {
        },
        handleInput(data: string) {
          if (isEscapeKey(data) || isEnterKey(data)) {
            done(undefined);
            return;
          }
          const step = scrollStep(data);
          if (step !== 0) {
            offset = Math.max(0, offset + step);
            tui.requestRender();
          }
        },
      };
    });

    report.bind(undefined);
  }

  /** The lines that need no network — everything the proxy already knows. */
  function reportHeader(): string[] {
    return [
      `**Junie Bridge** ${PLUGIN_VERSION} — running on port ${port}`,
    ];
  }

  type ModelsResponse = { data?: Array<{ id: string }> };

  async function buildReport(
    ctx: ExtensionCommandContext,
    opts?: { skipModels?: boolean; balanceInfo?: BalanceSnapshot | null },
  ): Promise<string> {
    try {
      const modelsRes = opts?.skipModels
        ? null
        : await fetch(`http://localhost:${port}/v1/models`);
      const modelsInfo = modelsRes && modelsRes.ok ? await modelsRes.json().catch(() => null) as ModelsResponse : null;

      const balanceInfo = opts?.balanceInfo ?? await fetchBalance(ctx);

      const lines = reportHeader();
      lines.push("");

      if (balanceInfo?.balanceLeft != null) {
        const money = makeAmountFormatter(balanceInfo.balanceUnit);
        lines.push(`**Balance:** ${money(balanceInfo.balanceLeft)} remaining`);

        if (startBalance != null) {
          lines.push(`**Session usage:** −${money(startBalance - balanceInfo.balanceLeft)}`);
        }

        if (balanceInfo.licenseType) {
          lines.push("");
          lines.push(`**License type:** \`${balanceInfo.licenseType}\``);
          if (balanceInfo.licenseType === "TRIAL") {
            lines.push(
              "*Unexpected license type? Junie may hand out free trial credits on top of your paid subscription." +
              " Once your free credits are spent your paid quota should display.*",
            );
          }
        }
      } else {
        const reason = balanceInfo?.error?.message ?? "no response from the proxy";
        lines.push(`**Balance:** unavailable — ${reason}`);
        lines.push("*If this persists, run /login to re-authenticate.*");
      }

      if (modelsInfo?.data) {
        lines.push("");
        lines.push(`**Models** (${modelsInfo.data.length}):`);
        for (const m of modelsInfo.data) {
          lines.push(`- ${m.id}`);
        }
      }

      return lines.join("\n");
    } catch (e) {
      return [
        ...reportHeader(),
        "",
        `**Error:** ${e instanceof Error ? e.message : String(e)}`,
      ].join("\n");
    }
  }

  async function buildTestReport(ctx: ExtensionCommandContext): Promise<string> {
    // In test mode the health check subsumes the plain model list — it shows
    // every model AND whether it answers — so buildReport skips that section.
    // The balance is read before and after the probes: they cost credits, so a
    // single concurrent reading would be neither pre- nor post-test — and the
    // delta makes the "costs a few credits" caveat concrete.
    const before = await fetchBalance(ctx);
    const testSection = await buildHealthSection(ctx);
    const after = await fetchBalance(ctx);

    const base = await buildReport(ctx, {
      skipModels: true,
      balanceInfo: after ?? before,
    });
    return [base, "", testSection, "", costLine(before, after)].filter(Boolean).join("\n");
  }

  /** `**Test cost:** $0.001` — only when both readings succeeded and the
   *  probes actually consumed something. */
  function costLine(before: BalanceSnapshot | null, after: BalanceSnapshot | null): string | undefined {
    if (before?.balanceLeft == null || after?.balanceLeft == null) return undefined;
    const spent = before.balanceLeft - after.balanceLeft;
    if (spent <= 0) return undefined;
    const money = makeAmountFormatter(after.balanceUnit ?? before.balanceUnit);
    return `**Test cost:** ${money(spent)}`;
  }

  async function buildHealthSection(ctx: ExtensionCommandContext): Promise<string> {
    try {
      const res = await fetch(`http://localhost:${port}/junie/test`, {
        headers: await authHeaders(ctx),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        return [
          `**Model health check:** failed — ${err?.error?.message ?? `HTTP ${res.status}`}`,
          "*If this persists, run /login to re-authenticate.*",
        ].join("\n");
      }

      const {results, totalMs} = (await res.json()) as {
        results: Array<{ id: string; ok: boolean; status: number; latencyMs: number; error?: string }>;
        totalMs: number;
      };

      const lines = [];
      const okCount = results.filter((r) => r.ok).length;
      lines.push(`**Model health check:** ${okCount}/${results.length} OK · ${(totalMs / 1000).toFixed(1)}s`);
      for (const r of results) {
        const mark = r.ok ? "✓" : "✗";
        const latency = `${(r.latencyMs / 1000).toFixed(1)}s`;
        const detail = r.ok ? latency : `HTTP ${r.status} in ${latency}${r.error ? ` — ${r.error.split("\n")[0].slice(0, 120)}` : ""}`;
        lines.push(`- ${mark} ${r.id} — ${detail}`);
      }
      return lines.join("\n");
    } catch (e) {
      return `**Model health check:** error — ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // /junie command for debugging and status; "test" arg probes every model live
  pi.registerCommand("junie", {
    description: "Show Junie proxy status, balance, and connectivity info (/junie test probes all models)",
    async handler(args, ctx) {
      const isTest = args?.trim() === "test";
      const pending = isTest ? buildTestReport(ctx) : buildReport(ctx);

      // pi.sendMessage() would be simpler, but every custom message is converted
      // into a user message for the LLM (convertToLlm in pi's core/messages) —
      // the `display` flag only controls TUI rendering. A status dump has no
      // business in the context window, so it goes into a dismissible overlay
      // instead. Without a TUI (RPC/print mode) there is nothing to show it in,
      // so the message is the fallback rather than losing the output entirely.
      if (!ctx.hasUI) {
        pi.sendMessage({customType: "junie-status", content: await pending, display: true});
        return;
      }

      // The balance call goes upstream to Grazie and takes a second or two.
      // Waiting for it before opening the overlay makes the command feel stuck,
      // so the overlay opens on the local facts and fills itself in.
      const placeholder = isTest
        ? [...reportHeader(), "", "**Balance:** loading…", "", "**Model health check:** probing all models… (this costs a few credits)"]
        : [...reportHeader(), "", "**Balance:** loading…", "", "**Models:** loading…"];

      const report = createLiveReport(placeholder.join("\n"));
      void pending.then((markdown) => report.set(markdown));

      await showOverlay(ctx, report);
    },
  });

  // Shutdown: close proxy when Pi exits
  pi.on("session_shutdown", async () => {
    server.close();
  });
}
