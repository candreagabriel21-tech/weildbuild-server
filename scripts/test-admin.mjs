// The LOCAL TEST STACK's admin account (npm run local / scripts/stack.mjs).
//
// local.mjs boots the main server with these as ADMIN_USERNAME /
// ADMIN_PASSWORD, so src/db/ensure.ts bootstraps a top_admin into the
// throwaway .local-test/ database on every boot of the test stack, and
// smoke-test.mjs signs in as it to exercise the /admin routes end to end
// (the delete-user cascade, the confirm rule, the admin-only rails).
//
// TEST-ONLY, like AUTH_SECRET / INTERNAL_TOKEN / PG_PASSWORD in local.mjs:
// this stack has its own database, its own ports (8765-8767 / 5455) and is
// never deployed. Production admins still come exclusively from the host's
// real ADMIN_USERNAME / ADMIN_PASSWORD env vars (see DEPLOY.md) - those
// always win too, because local.mjs sets them explicitly and dotenv never
// overrides an existing variable.
export const TEST_ADMIN = Object.freeze({
  username: 'SmokeAdmin',
  password: 'local-testing-admin-password',
});
