# Overview

## Development commands

Run these before handing off changes:

```bash
npm run format:check
npm run typecheck
npm run lint
npm test
```

Use formatting when needed:

```bash
npm run format
```

## Code style

- No region-like comment banners (e.g. `// ─── Section ───`). If code needs a
  banner to be navigable, extract a module or named function instead.
- In tests, keep blank lines between arrange, act, and assert blocks.
  A blank line means a phase boundary: never blank lines _inside_ a block.
  Comments, not blanks, group assertions within the assert block.
- In test files, tests come first, helpers below them: the file reads as a
  spec top to bottom, and helpers do not clutter the test narrative. This
  applies to helpers inside a `describe` too: they go after the last test
  they serve, never between or above tests.
- Assertions must fail usefully. Never `expect(arr.every(...)).toBe(true)`
  (reports only `expected true, received false`): use `toMatchObject` on
  arrays, tuple `toEqual` on projections, or per-element loops instead.
- Assertions must not run inside mock/handler callbacks (e.g. msw handlers):
  handlers record what they see, tests assert on the recorded data. This
  keeps AAA intact and failures attributable.
- Prefer `it.each`/parameterized tests over separate tests with near-identical
  bodies: one `it.each` per behavior, grouped in a describe named after it.
  Use `$field` interpolation in test names so each case is identifiable.
  Table cases may carry documentation-only fields (e.g. `why`) explaining why
  the case exists.
- No special characters (em dashes, arrows, emoji, check marks) in prose,
  test names or string literals: they garble in CI logs and some terminals.
  Plain punctuation only: `a resolves to b` not `a → b`, commas and colons
  instead of em dashes. A test asserting output that legitimately contains
  such characters is the only exception.
- vitest types its asymmetric matchers (`expect.any`, `expect.stringContaining`)
  as `any`, tripping the type-checked lint rules. Use small typed factories
  (`const anyNumber = (): number => expect.any(Number) as number`) instead of
  per-site disables or rule relaxation.

## Mocking and stubbing

- A stub returns canned answers so the unit under test can run; a mock
  records what the unit passed so tests can verify interactions. `vi.fn()`
  does both; keep the two roles separate in your head: stubbing answers
  "what does the collaborator say?", mocking verifies "what did the unit
  send?".
- Prefer `vi.mock`/`vi.mocked` over hand-rolled queues and recorders: a
  results array plus shift helpers is a re-invented mock without the call
  history. `mockImplementationOnce`/queued `mockImplementation` covers
  ordered responses.
- Partial-mock with `importOriginal` when the module exports something the
  code under test still needs (GOOGLE_ROUTES_PREFIX from core/server).
- A mock can be the observation point when the unit's wiring is the subject:
  capturing the bridge through the buildReportFor mock's call args proves
  what pi.ts passed, no network needed.
- Type test doubles against the real platform types (TurnEndEvent, the
  PiEvent union), not loose shapes: a typed fire() surfaced a dropped
  AbortSignal that untyped payloads hid. It also helps with the IDE when
  the user wants to inspect the types.

## Module structure

Dependency rule: `core/` and `ui/` never import pi's extension API at runtime (only types). `pi.ts` is the sole adapter;
`index.ts` re-exports it.

Within a file, order is: module vocabulary (constants, data tables) first,
then the public API (exported types, errors, functions), then internals.
