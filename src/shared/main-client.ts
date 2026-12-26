// Realtime + Game Hosts ask the Main Server questions only it can answer.
import { config } from "./config";

async function ask(path: string, body: unknown): Promise<any | null> {
  try {
    const res = await fetch(`${config.host.mainServerUrl}/internal/social/${path}`, {
      method: "POST",
      headers: { "x-internal-token": config.internalToken, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? await res.json() : null;
  } catch {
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
