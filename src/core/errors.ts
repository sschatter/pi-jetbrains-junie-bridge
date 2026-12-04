/** Error text shared by the proxy, the upstream client, and the stats report. */

/** The outcome of a fallible call: the value, or what went wrong. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

export function extractErrorMessage(e: unknown): string {
  const err = e as Error & { cause?: Error & { code?: string; cause?: Error } }
  const parts: string[] = [err?.message ?? String(e)]
  const cause = err?.cause
  if (cause) {
    parts.push(cause.message ?? String(cause))
    if (cause.code) parts.push(`code=${cause.code}`)
    const inner = cause.cause
    if (inner) parts.push(inner.message ?? String(inner))
  }
  return parts.filter(Boolean).join(' — ')
}

/** JSON `message` when it is a string, otherwise the body, capped at 200 characters. */
export function upstreamErrorDetail(body: string): string {
  const text = body.trim()
  const raw = text.slice(0, 200)
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || !('message' in parsed)) return raw
    return typeof parsed.message === 'string' ? parsed.message : raw
  } catch {
    return raw
  }
}

/** Run a closure, turning any failure into a Result error. Keeps `Error.message` only. */
export async function tryRun<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
