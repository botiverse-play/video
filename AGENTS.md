# AGENTS.md — @holtjs/video

- Pure ESM TypeScript (`src/*.ts`), bundled via `node scripts/pack.mjs` (`tsdown`) into `.pack/dist/`.
- Keep all source, tests, docs, and skills strictly vendor-neutral: never commit internal environment variable names, credentials, or external non-technical references.
- Verify changes with `pnpm run typecheck`, `pnpm run test`, and `pnpm run pack` before pushing.
