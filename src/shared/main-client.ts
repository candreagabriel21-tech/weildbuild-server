// Realtime + Game Hosts ask the Main Server questions only it can answer.
import { config } from "./config";

export type GateStatus = "unchecked" | "ok" | "unauthorized" | "error" | "unreachable";

let lastWarn = 0;
let gate: { status: GateStatus; detail: string } = { status: "unchecked", detail: "" };

/** What the last question to Main looked like. Shown in /health, so a
 *  misconfigured service can be recognised from outside. */
export function gateStatus(): { status: GateStatus; detail: string } {
  return { ...gate };
}

/** A refused or unanswered question used to be silent: a wrong
 *  INTERNAL_TOKEN or an unreachable Main simply dropped every friend push
 *  and invite with nothing in the log. Reported now, one line per minute. */
function reportGate(status: GateStatus, detail: string): void {
  gate = { status, detail };
  const now = Date.now();
  if (now - lastWarn < 60_000) return;
  lastWarn = now;
  if (status === "unauthorized") {
    console.warn(`[main-client] !!! Main Server rejected this service (${detail}). Friend pushes and invites are NOT delivered until INTERNAL_TOKEN is identical here and on Main.`);
  } else if (status === "unreachable") {
    console.warn(`[main-client] !!! Main Server unreachable at ${config.host.mainServerUrl} (${detail}). Friend pushes and invites are NOT delivered until it answers; check MAIN_SERVER_URL.`);
  } else if (status === "error") {
    console.warn(`[main-client] !!! Main Server answered ${detail} for /internal/social.`);
  }
}

async function ask(path: string, body: unknown): Promise<any | null> {
  try {
    const res = await fetch(`${config.host.mainServerUrl}/internal/social/${path}`, {
      method: "POST",
      headers: { "x-internal-token": config.internalToken, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      gate = { status: "ok", detail: "" };
      return await res.json();
    }
    reportGate(res.status === 401 || res.status === 403 ? "unauthorized" : "error", `HTTP ${res.status}`);
    return null;
  } catch (e: any) {
    reportGate("unreachable", String(e?.message || e));
    return null;
  }
}

/** false ONLY when Main clearly says the session is revoked or banned.
 *  If Main cannot be reached, the signature check still stands. */
export async function sessionStillValid(token: string): Promise<boolean> {
  const answer = await ask("session", { token });
  return answer?.valid !== false;
}

/** Fails closed: no answer means no delivery. */
export async function mayContact(from: string, to: string, kind: "friend" | "request"): Promise<boolean> {
  return (await ask("contact", { from, to, kind }))?.allowed === true;
}

/** Boot-time self-check: asks Main one question that needs no real users.
 *  The answer itself is always "not allowed"; what matters is whether Main
 *  answered at all. Returns the gate state after that question. */
export async function checkGate(): Promise<{ status: GateStatus; detail: string }> {
  await mayContact("__weildbuild_self_check__", "__weildbuild_self_check__", "friend");
  return gateStatus();
}
