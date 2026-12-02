import type { ExtensionCommandContext, Theme, ThemeColor } from '@earendil-works/pi-coding-agent'

/** Live report state shared with the overlay: readable text, replaceable
 *  while on screen, with a render hook the overlay owns. */
export type LiveReport = {
  readonly markdown: string
  set(next: string): void
  /** Called by the overlay once — and cleared again when it closes, so a
   *  late arriving response cannot poke a component that is already gone. */
  bind(render: (() => void) | undefined): void
}

/**
 * Report text that can be replaced while the overlay is already on screen,
 * so the balance round-trip does not have to be awaited before showing
 * anything.
 */
export function createLiveReport(initial: string): LiveReport {
  let markdown = initial
  let requestRender: (() => void) | undefined

  return {
    get markdown() {
      return markdown
    },
    set(next: string) {
      markdown = next
      requestRender?.()
    },
    /** Called by the overlay once — and cleared again when it closes, so a
     *  late arriving response cannot poke a component that is already gone. */
    bind(render: (() => void) | undefined) {
      requestRender = render
    },
  }
}

/** A run of text with one style — styling is applied after wrapping, so that
 *  the ANSI escapes never confuse the width arithmetic. */
type Span = { text: string; color?: ThemeColor; bold?: boolean; italic?: boolean }

function styleSpan({ text, color, bold, italic }: Span, theme: Theme): string {
  let styled = text
  if (bold) styled = theme.bold(styled)
  if (italic) styled = theme.italic(styled)
  if (color) styled = theme.fg(color, styled)
  return styled
}

/** Word-wrap styled spans, keeping each word's style intact. */
function wrapSpans(spans: Span[], width: number, indent: string, theme: Theme): string[] {
  const words = spans.flatMap((span) =>
    span.text
      .split(/\s+/)
      .filter(Boolean)
      .map((text) => ({ ...span, text })),
  )

  const lines: string[] = []
  let current: Span[] = []
  let length = 0
  const flush = (continuation: string) => {
    if (current.length > 0) lines.push(continuation + current.map((s) => styleSpan(s, theme)).join(' '))
    current = []
    length = 0
  }

  for (const word of words) {
    const added = length === 0 ? word.text.length : length + 1 + word.text.length
    if (length > 0 && added > width) flush(lines.length === 0 ? indent : `${indent}  `)
    current.push(word)
    length = length === 0 ? word.text.length : added
  }
  flush(lines.length === 0 ? indent : `${indent}  `)

  return lines.length > 0 ? lines : ['']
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
      if (word.startsWith('`') && word.endsWith('`')) {
        return { text: word.slice(1, -1), color: 'warning' as ThemeColor, bold: true }
      }
      return { text: word.replaceAll('`', ''), color: /\$\d/.test(word) ? 'success' : color }
    })
}

/**
 * Render one line of the report's markdown subset — `**Label:** value`,
 * whole-line `*italics*` for hints, `- ` bullets and `` `code` `` — giving
 * labels, values and amounts distinct colours.
 */
function renderReportLine(raw: string, width: number, theme: Theme): string[] {
  const plain = raw
  if (!plain.trim()) return ['']

  const indent = plain.startsWith('- ') ? '   ' : ' '
  const available = width - indent.length - 2

  // Hint text: "*…*"
  if (/^\*[^*].*\*$/.test(plain)) {
    return wrapSpans([{ text: plain.slice(1, -1), color: 'dim', italic: true }], available, indent, theme)
  }

  // Bullet: "- Tariff: $50.31 of $70.00" or a plain item like "- claude-opus-5"
  if (plain.startsWith('- ')) {
    const [, key, rest] = plain.slice(2).match(/^([^:]+:)?\s*(.*)$/s) ?? []
    const spans: Span[] = [{ text: '-', color: 'dim' }]
    if (key) spans.push({ text: key, color: 'muted' })
    // A bullet without a label carries the content itself, so it stays readable
    spans.push(...valueSpans(rest ?? '', key ? 'muted' : 'text'))
    return wrapSpans(spans, available, indent, theme)
  }

  // Heading with a label: "**Balance:** $5.00 remaining"
  const labelled = plain.match(/^\*\*(.+?)\*\*\s*(.*)$/s)
  if (labelled) {
    const [, label, rest] = labelled
    return wrapSpans(
      [{ text: label, color: 'accent', bold: true }, ...valueSpans(rest, 'muted')],
      available,
      indent,
      theme,
    )
  }

  // Plain body text (the model list) — full contrast, it is meant to be read
  return wrapSpans(valueSpans(plain, 'text'), available, indent, theme)
}

/** Show a report in a dismissible overlay, outside the conversation. */
export async function showOverlay(ctx: ExtensionCommandContext, report: LiveReport): Promise<void> {
  // Rendered by hand rather than with pi-tui's Markdown component: this is
  // content-aware — money amounts, `code` and labels get distinct colours —
  // and the report scrolls itself (Markdown does not clip or scroll).
  await ctx.ui.custom((tui, theme, keybindings, done) => {
    report.bind(() => tui.requestRender())

    // The TUI does not clip a component to the terminal — anything too tall
    // just pushes the conversation off-screen. So the report scrolls itself.
    let offset = 0

    return {
      render(width: number) {
        const inner = Math.max(20, width - 2)
        const body = report.markdown.split('\n').flatMap((raw) => renderReportLine(raw, inner, theme))

        const viewport = Math.max(5, (process.stdout.rows ?? 24) - 10)
        const maxOffset = Math.max(0, body.length - viewport)
        offset = Math.min(offset, maxOffset)

        const rule = theme.fg('accent', '─'.repeat(width))
        const hint =
          maxOffset > 0
            ? ` ↑/↓ to scroll (${offset + 1}-${Math.min(offset + viewport, body.length)} of ${body.length}) · Enter/Esc to close`
            : ' Press Enter or Esc to close'

        return [rule, ...body.slice(offset, offset + viewport), theme.fg('dim', hint), rule]
      },
      invalidate() {},
      handleInput(data: string) {
        if (keybindings.matches(data, 'tui.select.cancel') || keybindings.matches(data, 'tui.select.confirm')) {
          done(undefined)
          return
        }
        let step = 0
        if (keybindings.matches(data, 'tui.select.up') || data === 'k') step -= 1
        else if (keybindings.matches(data, 'tui.select.down') || data === 'j') step += 1
        else if (keybindings.matches(data, 'tui.select.pageUp')) step -= 10
        else if (keybindings.matches(data, 'tui.select.pageDown') || data === ' ') step += 10
        if (step !== 0) {
          offset = Math.max(0, offset + step)
          tui.requestRender()
        }
      },
    }
  })

  report.bind(undefined)
}
