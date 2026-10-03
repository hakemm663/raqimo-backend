/**
 * Fixed test identities shared by the SQL seed and the e2e specs.
 *
 * The UUIDs here are the `sub` claims the test-auth harness mints tokens for, AND
 * the `auth.users.id` / `business_members.user_id` the seed inserts — so a minted
 * token resolves, under real Postgres RLS, to the seeded membership. Keep these
 * in lockstep with test/seed/seed.sql.
 */

/** User A — owner of Business 1 only. */
export const USER_A = {
  id: '0a000000-0000-4000-8000-000000000001',
  email: 'owner-a@raqimo.test',
};

/** User B — owner of Business 2, AND a viewer in Business 1 (cross-role case). */
export const USER_B = {
  id: '0b000000-0000-4000-8000-000000000002',
  email: 'owner-b@raqimo.test',
};

/** Business 1 — owned by A; B is a viewer. */
export const BIZ_1 = {
  id: 'b1000000-0000-4000-8000-000000000001',
  name: 'Alpha Trading (test)',
};

/** Business 2 — owned by B; A has no membership (isolation target). */
export const BIZ_2 = {
  id: 'b2000000-0000-4000-8000-000000000002',
  name: 'Beta Supplies (test)',
};
