// WeildBuild, outage-resilience test (no database, no server processes)
//
// The report: "logging in and not being able to reach the server logs you
// out (DELETES your login session)... if the bridge is down or a server
// fails, everyone has to re-log back in" and "games don't appear for
// anyone". Reproduced on the local stack: with the database bridge offline,
//   - the session lookup FAILED and was reported as { authenticated: false },
//     so every page reload deleted the player's saved login;
//   - the rate limiter could not count and answered 429 for every page load;
//   - the games list swallowed its error and answered an empty list.
//
// This pins the rules: an unreachable database is "could not check", never
// "signed out", never "too many requests" and never "no games".
//
// Usage: npx tsx tests/test-outage-resilience.ts

import assert from "node:assert";

/**
 * A stand-in for the Prisma bridge proxy. `mode` is "offline" (every call
 * rejects exactly like the real fast-fail) or "online" (answers from `rows`).
 */
const OFFLINE_MESSAGE = "bridge offline - laptop not connected (fast-fail)";
function makePrisma() {
  const state = { mode: "online" as "online" | "offline", rows: new Map<string, unknown>(), calls: [] as string[] };
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, op: string) => {
          if (typeof op !== "string") return undefined;
          return async (args: any = {}) => {
            state.calls.push(`${name}.${op}`);
            if (state.mode === "offline") throw new Error(OFFLINE_MESSAGE);
            if (op === "findUnique") {
              const key = `${name}:${JSON.stringify(args.where)}`;
              return state.rows.has(key) ? state.rows.get(key) : null;
            }
            if (op === "findMany") return Array.from(state.rows.values()).filter((r: any) => r.__model === name);
            if (op === "create") {
              // Index new rows by their primary key the same way findUnique looks them up.
              const d = args.data ?? {};
              const pk = d.identifier ?? d.token ?? d.id ?? d.username;
              const row = { ...d, __model: name };
              state.rows.set(`${name}:${JSON.stringify({ [d.identifier !== undefined ? "identifier" : d.token !== undefined ? "token" : d.id !== undefined ? "id" : "username"]: pk })}`, row);
              return row;
            }
            if (op === "update") return { ...args.data };
            return null;
          };
        },
      }
    );
  const prisma = new Proxy({} as Record<string, unknown>, {
    get: (_t, name: string) => (typeof name === "string" ? model(name) : undefined),
  });
  return { prisma, state };
}

process.env.WB_FASTSTORE = "0"; // never touch the real journal from a test
const fake = makePrisma();
(global as any).__wbPrisma = fake.prisma;
process.env.AUTH_SECRET = process.env.AUTH_SECRET || "test-secret-outage-resilience";

const OK = (v: unknown) => String(v).includes("still signed in");

async function main() {
  const { verifySession, SessionCheckUnavailable } = await import("../src/db/sessions");
  const { requireRateLimit } = await import("../src/db/ratelimits");
  const { getAllGames } = await import("../src/db/data");
  const { describeError } = await import("../src/shared/http");
  const { attachUser, requireAuth } = await import("../src/main/middleware");
  const { signSessionToken } = await import("../src/shared/jwt");

  const token = await signSessionToken("Alice");

  // --- 1. the session lookup: three answers, never confused ----------------------
  fake.state.mode = "online";
  fake.state.rows.set(`session:${JSON.stringify({ token })}`, { token, username: "Alice", createdAt: new Date() });
  assert.equal(await verifySession(token), "Alice", "online: a live session verifies");
  console.log("✓ online: a live session verifies");

  fake.state.mode = "offline";
  const err = describeError(new SessionCheckUnavailable());
  assert.equal(err.status, 503, "a failed check is 503, not 401");
  assert.equal(err.code, "session_check_unavailable");
  assert.ok(OK(err.message), `the message keeps the player calm: "${err.message}"`);
  console.log("✓ a failed session check maps to 503 session_check_unavailable (not 401)");

  // A session verified before the outage stays valid: the cache answers.
  assert.equal(await verifySession(token), "Alice", "a warm session survives the outage");
  console.log("✓ a session verified before the outage keeps working (no lookup needed)");

  // A session never seen by this process: "could not check", NOT null.
  const freshToken = await signSessionToken("Bob");
  fake.state.rows.set(`session:${JSON.stringify({ token: freshToken })}`, { token: freshToken, username: "Bob" });
  await assert.rejects(verifySession(freshToken), SessionCheckUnavailable, "an unknown session throws during an outage");
  console.log("✓ an unchecked session during an outage throws SessionCheckUnavailable (never null)");

  // Online again, a row that is really gone is a definitive null.
  fake.state.mode = "online";
  fake.state.rows.delete(`session:${JSON.stringify({ token: freshToken })}`);
  assert.equal(await verifySession(freshToken), null, "online + no row = definitively signed out");
  console.log("✓ online + no session row = definitively signed out (null)");
  // A forged ticket (no row) is also definitive - and only online.
  const forged = await signSessionToken("Mallory");
  assert.equal(await verifySession(forged), null, "a ticket without a session row is rejected");
  console.log("✓ a validly signed ticket with no session row is rejected");

  // --- 2. requireAuth: 503 while the check is unavailable, 401 only when signed out
  const runAuth = async (reqToken: string) => {
    const req: any = { headers: reqToken ? { "x-session-token": reqToken } : {} };
    const res: any = { statusCode: 200, body: null as any, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
    await new Promise<void>((resolve) => attachUser(req as any, res as any, () => resolve()));
    const username = await requireAuth(req as any, res as any);
    return { status: res.statusCode, body: res.body, username };
  };
  fake.state.mode = "offline";
  const outage = await runAuth(forged);
  assert.equal(outage.status, 503, "outage: requireAuth answers 503");
  assert.equal(outage.body.code, "session_check_unavailable");
  assert.equal(outage.username, null);
  console.log("✓ requireAuth during an outage: 503 (the client keeps its login)");
  fake.state.mode = "online";
  const signedOut = await runAuth(forged);
  assert.equal(signedOut.status, 401, "online + no session: a real 401");
  assert.equal(signedOut.body.code, undefined);
  console.log("✓ requireAuth with a revoked session: the real 401");
  const signedIn = await runAuth(token);
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.username, "Alice");
  console.log("✓ requireAuth with a live session: the username");

  // --- 3. the rate limiter: an outage is never "too many requests" --------------
  fake.state.mode = "offline";
  assert.equal(await requireRateLimit("general_api", "1.2.3.4"), null, "browsing fails OPEN during an outage");
  assert.equal(await requireRateLimit("join_instance", "Alice"), null, "joining a game fails OPEN (placement is in memory)");
  for (const endpoint of ["login", "register", "guest", "create_game", "buy_item"]) {
    const block = await requireRateLimit(endpoint, "1.2.3.4");
    assert.ok(block, `${endpoint} stays closed during an outage`);
    assert.equal(block!.status, 503, `${endpoint}: honest 503, not 429`);
    assert.equal(block!.code, "database_offline");
    assert.ok(!/too many/i.test(block!.error), `${endpoint}: no "too many requests" wording`);
  }
  console.log("✓ rate limiter: browsing/joining pass; sensitive actions get an honest 503, never 429");
  fake.state.mode = "online";
  assert.equal(await requireRateLimit("login", "1.2.3.4"), null, "online: the first attempt is allowed");
  console.log("✓ rate limiter online: counting works again");

  // --- 4. the games list reports a failure instead of pretending to be empty ----
  fake.state.mode = "offline";
  await assert.rejects(getAllGames(), (e: Error) => e.message === OFFLINE_MESSAGE, "the list rejects while offline");
  console.log("✓ getAllGames() rejects during an outage (no silent empty list)");
  fake.state.mode = "online";
  fake.state.rows.set("game:g1", { __model: "game", id: "g1", name: "World", description: "", creator: "Alice", plays: 1, created: new Date(), lastUpdate: new Date(), extraData: {} });
  const list = await getAllGames() as any[];
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "World");
  console.log("✓ getAllGames() online: lists the games");

  // --- 5. the HTTP contract the client relies on --------------------------------
  const express = (await import("express")).default;
  const { authRouter } = await import("../src/main/routes/auth");
  const { bootstrapRouter } = await import("../src/main/routes/bootstrap");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  app.use("/api/bootstrap", bootstrapRouter);
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  const get = async (path: string, tok?: string) => {
    const res = await fetch(base + path, { headers: tok ? { "x-session-token": tok } : {} });
    return { status: res.status, body: await res.json() };
  };
  try {
    fake.state.mode = "offline";
    const bobToken = await signSessionToken("Bob");
    const auth503 = await get("/auth", bobToken);
    assert.equal(auth503.status, 503, "GET /auth during an outage is 503");
    assert.equal(auth503.body.code, "session_check_unavailable");
    assert.equal(auth503.body.authenticated, undefined, "it must NOT say authenticated: false");
    console.log("✓ GET /auth during an outage: 503 { code: session_check_unavailable } - never authenticated: false");

    const boot = await get("/bootstrap", bobToken);
    assert.equal(boot.status, 200, "bootstrap still answers during an outage");
    assert.equal(boot.body.authenticated, null, "bootstrap reports the session as unknown (null)");
    assert.equal(boot.body.gamesOk, false, "bootstrap says the games list FAILED");
    console.log("✓ GET /bootstrap during an outage: authenticated: null, gamesOk: false");

    const noTok = await get("/auth");
    assert.equal(noTok.status, 200);
    assert.deepEqual(noTok.body, { authenticated: false }, "no ticket at all is still a definitive answer");
    console.log("✓ GET /auth without a ticket: { authenticated: false } (definitive)");

    fake.state.mode = "online";
    const gone = await get("/auth", bobToken);
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.body, { authenticated: false }, "online + no row = signed out");
    console.log("✓ GET /auth with a revoked session online: { authenticated: false } (definitive)");
  } finally {
    server.close();
  }

  console.log("\n✓ outage resilience: ALL PASS");
}

main().catch((e) => {
  console.error("✗ outage-resilience test failed:", e);
  process.exit(1);
});
