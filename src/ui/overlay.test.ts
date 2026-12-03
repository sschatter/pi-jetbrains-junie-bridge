/**
 * Tests for the report overlay rendering: a report (the overlay's markdown
 * subset) rendered at two widths, snapshotted. Input handling is the UI
 * part and deliberately untested here.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Theme } from '@earendil-works/pi-coding-agent'
import { createOverlayCapturingCtx } from '../../test/helpers/fake-pi'
import { createLiveReport, showOverlay } from './overlay'

/** A marker theme: styling shows as {color}...{/color}, readable in snapshots. */
const markerTheme = {
  fg: (color: string, text: string) => `{${color}}${text}{/${color}}`,
  bold: (text: string) => `{b}${text}{/b}`,
  italic: (text: string) => `{i}${text}{/i}`,
} as unknown as Theme

/** An identity theme: styling is a no-op, so rendered length is visible length. */
const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as unknown as Theme

describe('report rendering', () => {
  /** A report covering every markdown shape the renderer knows. */
  const REPORT = [
    '**Junie Bridge** 1.3.2 — running on port 4711',
    '',
    '**Balance:** $5.00 remaining',
    '',
    '**License type:** `AIP`',
    '',
    '- Tariff: $50.31 of $70.00',
    '- claude-opus-5',
    '',
    '*If this persists, run /login to re-authenticate.*',
    '',
    'Plain body text with a $0.02 amount and `code` inline.',
  ].join('\n')

  it.each([
    { width: 80, why: 'typical terminal' },
    { width: 40, why: 'narrow terminal forces wrapping' },
  ])('renders the full report shape at width $width', async ({ width }) => {
    const lines = await renderAt(REPORT, width)

    expect(lines.length).toBeGreaterThan(0)
    expect(lines).toMatchSnapshot()
  })

  it('wraps long lines instead of overflowing the available width', async () => {
    const long = '- Tariff: ' + 'word '.repeat(30) + 'end'
    const lines = await renderAt(long, 40, plainTheme)

    // the rule and the hint aside, no body line exceeds the terminal width
    const body = lines.slice(1, -2)
    for (const line of body) {
      expect(line.length, `line: ${line}`).toBeLessThanOrEqual(40)
    }
  })

  it('swaps the rendered content when the report is replaced', async () => {
    const { ctx, component } = createOverlayCapturingCtx({ theme: markerTheme })
    const report = createLiveReport('**Balance:** loading…')

    const shown = showOverlay(ctx, report)
    await Promise.resolve()

    report.set('**Balance:** $5.00 remaining')
    const lines = component().render(80)

    expect(lines.join('\n')).toContain('$5.00')
    expect(lines.join('\n')).not.toContain('loading')
    await shown
  })
})

describe('createLiveReport', () => {
  it('notifies the bound render hook on set, not before', () => {
    const report = createLiveReport('initial')
    const requestRender = vi.fn()
    report.bind(requestRender)

    report.set('next')

    expect(report.markdown).toBe('next')
    expect(requestRender).toHaveBeenCalledTimes(1)

    // cleared bind: a late set must not reach a closed overlay
    report.bind(undefined)
    report.set('late')
    expect(report.markdown).toBe('late')
    expect(requestRender).toHaveBeenCalledTimes(1)
  })
})

/** Show the report in a captured overlay, render once at a width. */
async function renderAt(markdown: string, width: number, theme: Theme = markerTheme): Promise<readonly string[]> {
  const { ctx, component } = createOverlayCapturingCtx({ theme })
  const report = createLiveReport(markdown)

  const shown = showOverlay(ctx, report)
  // ui.custom resolves immediately; one microtask lets showOverlay settle
  await Promise.resolve()

  void shown
  return component().render(width)
}
