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
- Prefer `it.each`/parameterized tests over separate tests with near-identical
  bodies: one `it.each` per behavior, grouped in a describe named after it.
  Use `$field` interpolation in test names so each case is identifiable.
- No special characters (em dashes, arrows, emoji, check marks) in prose,
  test names or string literals: they garble in CI logs and some terminals.
  Plain punctuation only: `a resolves to b` not `a → b`, commas and colons
  instead of em dashes. A test asserting output that legitimately contains
  such characters is the only exception.

## Module structure

Dependency rule: `core/` and `ui/` never import pi's extension API at runtime
(only types). `pi.ts` is the sole adapter; `index.ts` re-exports it.

Within a file, order is: module vocabulary (constants, data tables) first,
then the public API (exported types, errors, functions), then internals.