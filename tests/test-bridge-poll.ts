// WeildBuild, bridge long-poll test: a job is never lost and never run twice
//
// The laptop's log showed "poll error, retry in 2ms: The operation was
// aborted due to timeout" over and over. The server held an empty poll for
// 30 s and the laptop gave up after 30 s too, so every idle poll ended as an
// error - and a job handed over in that last moment was written into a dead
// response and lost for 60 s.
//
// Now: an idle poll is a normal empty answer; jobs leave the queue only for
// a response that can be written; and a laptop that confirms its deliveries
// ("ack" capability) makes the server hand an unconfirmed job to the next
// poll within ACK_TIMEOUT_MS instead of losing it.
//
// Usage: npx tsx tests/test-bridge-poll.ts

import assert from "node:assert";
import express from "express";

process.env.INTERNAL_TOKEN = "test-bridge-token";
process.env.BRIDGE_POLL_HOLD_MS = "400"; // the real hold is 25 s; the test only needs the behaviour
// Well above the ack timeout and the test's own waits (an acknowledged job
// must not fail while the test is still looking at it).
process.env.BRIDGE_JOB_TIMEOUT_MS = "1500";
process.env.BRIDGE_ACK_TIMEOUT_MS = "300";
process.env.WB_FASTSTORE = "0";

interface Job { jobId: string; type: string; key?: string }

async function main() {
  const { bridgeRouter, enqueueBridgeJob } = await import("../src/bridge/render-bridge");

  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use("/__bridge", bridgeRouter);
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/__bridge`;
  const H = { "x-internal-token": "test-bridge-token", "Content-Type": "application/json" };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A poll like the laptop's: batch mode, advertising the ack capability unless told otherwise. */
  const poll = (opts: { signal?: AbortSignal; ack?: boolean; batch?: boolean } = {}) => {
    const headers: Record<string, string> = { "x-internal-token": H["x-internal-token"] };
    if (opts.ack !== false) headers["x-wb-cap"] = "tx,gzip,ack";
    return fetch(`${base}/poll${opts.batch === false ? "" : "?batch=1"}`, { headers, signal: opts.signal });
  };
  const jobsOf = async (res: Response): Promise<Job[]> => {
    assert.equal(res.status, 200, "poll answered 200");
    const body = await res.json();
    if (Array.isArray(body?.jobs)) return body.jobs;
    if (body?.jobId) return [body];
    return [];
  };
  const ack = (jobs: Job[]) => fetch(`${base}/ack`, { method: "POST", headers: H, body: JSON.stringify({ jobIds: jobs.map((j) => j.jobId) }) });
  const result = (jobId: string, data: unknown) => fetch(`${base}/result`, { method: "POST", headers: H, body: JSON.stringify({ jobId, ok: true, data }) });
  /** Poll (and ack like the bridge does) until a job arrives or the deadline passes. */
  const receive = async (withinMs: number, ackIt = true): Promise<Job[]> => {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const jobs = await jobsOf(await poll());
      if (jobs.length) {
        if (ackIt) assert.equal((await ack(jobs)).status, 204);
        return jobs;
      }
      assert.ok(Date.now() < deadline, `no job arrived within ${withinMs} ms`);
    }
  };
  const probe = (key: string) => {
    const p = enqueueBridgeJob({ type: "storage.get", bucket: "weildbuild", key });
    p.catch(() => {}); // a failure is reported where the test awaits it, not as a crash
    return p;
  };
  const expectEmptySoon = async (label: string): Promise<void> => {
    await sleep(350); // past the ack timeout: a re-queued job would be waiting by now
    const jobs = await jobsOf(await poll());
    assert.equal(jobs.length, 0, label);
  };

  try {
    // 1. An idle poll is a normal empty answer when the hold ends - never the laptop's timeout.
    const t0 = Date.now();
    const idle = await poll();
    assert.deepEqual(await idle.json(), { jobs: [] });
    assert.ok(Date.now() - t0 >= 350 && Date.now() - t0 < 2000, `held for the configured hold (${Date.now() - t0} ms)`);
    console.log("✓ an idle poll ends as a normal empty answer after the hold");

    // 2. A job queued while a poll waits is delivered to that poll.
    const waiting = poll();
    await sleep(100);
    const first = probe("probe.txt");
    const got = await jobsOf(await waiting);
    assert.equal(got.length, 1);
    assert.equal(got[0].type, "storage.get");
    await ack(got);
    await result(got[0].jobId, "probe-value");
    assert.equal(await first, "probe-value");
    console.log("✓ a queued job is delivered to the waiting poll");

    // 3. The laptop goes away while a poll waits: nothing is lost. The job may
    //    slip into the dying response - then the missing acknowledgement puts
    //    it back, and the next poll gets exactly that job, exactly once.
    const controller = new AbortController();
    const abandoned = poll({ signal: controller.signal }).catch((e: any) => `aborted: ${e.name}`);
    await sleep(100);
    controller.abort();
    assert.match(String(await abandoned), /aborted/);
    const after = probe("after.txt");
    const again = await receive(2000);
    assert.equal(again.length, 1);
    assert.equal(again[0].key, "after.txt");
    await result(again[0].jobId, "after-value");
    assert.equal(await after, "after-value");
    await expectEmptySoon("the job that slipped into the dead poll was delivered a second time");
    console.log("✓ a poll whose laptop left loses nothing: the next poll gets the job once");

    // 4. A delivery the laptop never confirms is handed to the next poll within the ack timeout.
    const lost = probe("lost.txt");
    const firstDelivery = await receive(1000, false); // received, but no acknowledgement
    assert.equal(firstDelivery.length, 1);
    await sleep(100);
    const secondDelivery = await receive(1500);
    assert.equal(secondDelivery.length, 1);
    assert.equal(secondDelivery[0].jobId, firstDelivery[0].jobId, "the same job is delivered again");
    await result(secondDelivery[0].jobId, "second");
    assert.equal(await lost, "second");
    console.log("✓ an unconfirmed delivery is re-queued within the ack timeout (no 60 s stall)");

    // 5. A confirmed delivery is NEVER sent again: a job is not run twice.
    const confirmed = probe("confirmed.txt");
    const delivery = await receive(1000); // acked
    assert.equal(delivery.length, 1);
    await expectEmptySoon("an acknowledged job was delivered a second time");
    await result(delivery[0].jobId, "confirmed-value");
    assert.equal(await confirmed, "confirmed-value");
    console.log("✓ an acknowledged job is not delivered again (nothing runs twice)");

    // 6. A late acknowledgement cancels the retry copy that was already queued.
    const late = probe("late.txt");
    const lateDelivery = await receive(1000, false); // not acked in time...
    await sleep(400); // ...so the server queues a retry copy
    assert.equal((await ack(lateDelivery)).status, 204); // ...but then the confirmation arrives
    await expectEmptySoon("the retry copy stayed queued after the late acknowledgement");
    await result(lateDelivery[0].jobId, "late-value");
    assert.equal(await late, "late-value");
    console.log("✓ a late acknowledgement removes the retry copy");

    // 7. A laptop without the ack capability keeps the timeout rule: an
    //    unanswered delivery is tried once more, then it fails.
    const legacy = probe("legacy.txt");
    const legacyDelivery = await jobsOf(await poll({ ack: false }));
    assert.equal(legacyDelivery.length, 1);
    await sleep(1600); // past the job timeout (1500 ms)
    const legacyRetry = await jobsOf(await poll({ ack: false }));
    assert.equal(legacyRetry.length, 1);
    assert.equal(legacyRetry[0].jobId, legacyDelivery[0].jobId, "the same job is delivered a second time");
    await result(legacyRetry[0].jobId, "legacy-value");
    assert.equal(await legacy, "legacy-value");
    console.log("✓ a laptop without acks gets one retry after the job timeout");

    // 8. A laptop without acks that never answers at all: the job fails after
    //    the second timeout instead of waiting forever.
    const doomed = probe("doomed.txt");
    const failure = assert.rejects(doomed, /bridge job timed out/);
    await jobsOf(await poll({ ack: false })); // delivery 1, never answered
    await sleep(1600);
    await jobsOf(await poll({ ack: false })); // delivery 2, never answered
    await failure;
    console.log("✓ an unanswered job fails after its retry (no endless waiting)");

    // 9. An old laptop polling without batch=1 still receives one job as a single object.
    const single = probe("single.txt");
    const singleRes = await poll({ ack: false, batch: false });
    assert.equal(singleRes.status, 200);
    const singleBody = await singleRes.json();
    assert.equal(typeof singleBody.jobId, "string");
    assert.equal(singleBody.key, "single.txt");
    await result(singleBody.jobId, "single-value");
    assert.equal(await single, "single-value");
    console.log("✓ a non-batch poll receives one job as a single object");

    // 10. Nothing is left behind.
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.pending, 0, "no pending jobs");
    assert.equal(status.queued, 0, "no queued jobs");
    console.log("✓ no job is left pending or queued");

    console.log("\n✓ bridge long-poll: ALL PASS");
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error("✗ bridge long-poll test failed:", e);
  process.exit(1);
});
