// Smoke test against a RUNNING server (staging or production). Usage: node scripts/smoke.mjs https://your-server.onrender.com
// Checks the things an operator needs to know before promoting: health, version, env, bridge, catalog, a guest session.
const base = (process.argv[2] || "http://localhost:8000").replace(/\/+$/, "");
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`); if (!ok) failed += 1; };

const h = await (await fetch(`${base}/health`)).json();
check("health", h.status === "ok", `db=${h.db} env=${h.env} v${h.version}`);
if (h.db === "bridge") check("computer connected", h.bridge.connected === true, `pending=${h.bridge.pending} polls=${h.bridge.activePolls}`);
const v = await (await fetch(`${base}/version`)).json();
check("version endpoint", typeof v.latest === "string" && v.latest.length > 0, `latest=${v.latest} env=${v.env}`);
const g = await (await fetch(`${base}/api/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "guest" }) })).json();
check("guest session", g.success === true && typeof g.sessionToken === "string", g.user?.username);
const b = await (await fetch(`${base}/api/bootstrap`, { headers: { "x-session-token": g.sessionToken || "" } })).json();
check("bootstrap", Array.isArray(b.games) && Array.isArray(b.items), `games=${b.games?.length} items=${b.items?.length}`);
check("item catalog seeded", (b.items?.length || 0) >= 30, `${b.items?.length} items`);
const nf = await fetch(`${base}/api/nothing`);
check("404 is JSON", nf.status === 404 && (await nf.json()).code === "not_found");
console.log(failed ? `\n${failed} check(s) failed` : "\nall smoke checks passed");
process.exit(failed ? 1 : 0);
