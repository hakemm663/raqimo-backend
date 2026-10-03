/**
 * Gate for stack-backed (Wave-2) e2e tests.
 *
 * These suites require the LOCAL Supabase stack (Postgres + migrations + seed).
 * Per the wave plan, data-platform solely owns `supabase start` / `db reset`
 * this wave; booting the migration-backed suite now would collide. So these
 * suites are SKIPPED unless `E2E_STACK=1` is set — which Wave-2 will set once
 * migrations are signalled stable.
 *
 *   E2E_STACK=1 jest --config test/jest-e2e.json
 *
 * Using `describeStack` instead of `describe` keeps the Wave-1 run green while
 * the full spec (assertions, seed usage, structure) is written and reviewable
 * now.
 */
export const STACK_ENABLED = process.env.E2E_STACK === '1' || process.env.E2E_STACK === 'true';

export const describeStack: jest.Describe = (STACK_ENABLED ? describe : describe.skip) as jest.Describe;
