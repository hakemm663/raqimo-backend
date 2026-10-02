# NestJS 10 → 12 upgrade — status (branch `chore/nestjs-12-upgrade`)

**Status: viable but INCOMPLETE. Do not merge into `feat/backend-production-ready`
until the test harness runs.** This branch is a prepared starting point, kept
isolated so the green release branch stays mergeable.

## Why this exists
`npm audit` flags 4 moderate advisories (`@nestjs/core` ≤11 injection chain,
GHSA-36xv-jgw5-4q75) whose only fix is NestJS 12. That is a two-major jump that
pulls in **Express 5**, so it was deliberately kept out of the release branch.

## What works on this branch ✅
- Dependencies resolve to a coherent Nest 12 set:
  - `@nestjs/common/core/platform-express/testing` `^12.1.2`
  - `@nestjs/config ^12.0.1`, `@nestjs/swagger ^12.0.2`, `@nestjs/throttler ^6.7.1`
  - `express 5.2.1` (via platform-express 12), `@types/express ^5`
  - build tools pinned to `@nestjs/cli ^11` + `@nestjs/schematics ^11` (see blocker 2)
- `npx tsc --noEmit` — **clean**.
- `npm run build` — **clean**.
- **The real AppModule boots** under Nest 12 + Express 5: `npm run openapi`
  instantiates the full DI graph and emits `openapi.json` (81 paths). So routing,
  guards, pipes, DI and Swagger all work on 12.

## Blockers (remaining work) ❌
1. **Jest test harness does not run under the Nest 12 deps.** Every spec fails to
   load with `SyntaxError: Cannot use import statement outside a module` at the
   spec's own first `import` line — i.e. ts-jest/jest is no longer transpiling the
   `.ts` specs to CJS once the Nest 12 dependency graph is present. Tried and
   ruled out: `isolatedModules: true`; pinning `ts-jest` back to 29.2.5. The cause
   is almost certainly an ESM-only package introduced in the Nest 12 chain that
   jest resolves through the wrong transformer. Likely fixes to investigate:
   `transformIgnorePatterns` to force-transform the offending ESM dep, switching
   the jest transform to SWC (`@swc/jest`), or moving the e2e/unit configs to
   jest's ESM mode. Until specs run, the upgrade is unverified and must not merge.
2. **`@nestjs/schematics@12` requires TypeScript ≥ 6** (not yet stable). This
   branch keeps `cli`/`schematics` at `^11` (TS-5 compatible) as a workaround;
   `nest build` works. A full move to schematics 12 would require a TS 6 upgrade.

## Recommended path
Do this as its own PR after `feat/backend-production-ready` merges and soaks:
1. Fix blocker 1 (jest transform) and get `npm test`, `npm run test:e2e`, and the
   stack suites green under Nest 12.
2. Boot smoke + the mutating `scripts/smoke.sh` against a **non-prod** preview.
3. Re-run `npm audit` (the 4 moderate advisories should clear) and the FOSSA
   Security Analysis check.
4. Decide on blocker 2 (stay on cli/schematics 11, or take TS 6).

The dependency bumps on this branch (package.json + lock) are the hard part done;
the remaining work is test-tooling, not application code.
