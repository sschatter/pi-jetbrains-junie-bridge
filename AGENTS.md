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

## Module structure

Dependency rule: `core/` and `ui/` never import pi's extension API at runtime
(only types). `pi.ts` is the sole adapter; `index.ts` re-exports it.

Within a file, order is: module vocabulary (constants, data tables) first,
then the public API (exported types, errors, functions), then internals.