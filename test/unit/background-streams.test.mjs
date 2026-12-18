// background.js: stream saves through the offscreen engine, header rules, cancelling, "download all" and
// what happens when the worker restarts in the middle of a save.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setup, flush, waitFor, senders, EXT_ID } from "../helpers/fake-chrome-background.mjs";

import "../../engine/hosts.js";

const { PRIVATE_URL_CONDITIONS } = globalThis;
const ENGINE_ONLY = { initiatorDomains: [EXT_ID], tabIds: [-1], resourceTypes: ["xmlhttprequest", "other"] };
const STREAM = "https://cdn.example/hls/master.m3u8";
const engine = (env, message) => env.send({ type: "engine", ...message }, senders.engine);
const started = (env, jobId) => waitFor(() => env.env.calls.offscreen.find((m) => m.type === "start" && m.job.jobId === jobId),
  `start of ${jobId}`);

function startStream(env, overrides = {}) {
  return env.send({ type: "download", kind: "playlist", url: STREAM, title: "Night Train (2026) - Watch Online",
    referer: "https://site.example/watch", jobId: "j1", tabId: 7, ...overrides });
}

// Plays the engine's part: answers "start" by finishing the job (or failing it) shortly after.
function autoEngine(env, plan = () => ({ event: "done" })) {
  env.env.offscreenHandler = async (msg) => {
    if (msg.type === "start") {
      setImmediate(async () => {
        const { event, variantUrls, error, cancelled } = plan(msg.job);
        if (event === "failed") {
          await engine(env, { jobId: msg.job.jobId, event, error, cancelled });
          return;
        }
        await engine(env, { jobId: msg.job.jobId, event: "done", blobUrl: `blob:${msg.job.jobId}`,
          filename: `${msg.job.title}.mp4`, size: 100, qualityLabel: "720p", mode: "hls", variantUrls });
        const id = env.env.nextDownloadId - 1;
        env.env.downloadItems.set(id, { id, filename: `/dl/${msg.job.title}.mp4` });
        await env.chrome.downloads.onChanged.fire({ id, state: { current: "complete" } });
      });
    }
    if (msg.type === "cancel") {
      setImmediate(() => engine(env, { jobId: msg.jobId, event: "failed", cancelled: true, error: "Cancelled." }));
    }
    return { ok: true };
  };
}

describe("a stream save, start to finish", () => {
  test("starts the engine, applies header rules, tracks progress and saves the result", async () => {
    const env = setup({ now: 1234 });
    const reply = startStream(env, { headers: { referer: "https://player.example/embed", origin: "https://player.example" },
      streamQuality: "720", connections: "8" });
    const start = await started(env, "j1");

    // The offscreen document was created once, for blobs.
    assert.deepEqual(env.env.calls.createDocument, [{ url: "offscreen.html", reasons: ["BLOBS"],
      justification: "Joins downloaded video pieces into one MP4 file and hands it to the download manager." }]);
    assert.deepEqual(start, { target: "offscreen", type: "start", job: { jobId: "j1", url: STREAM,
      title: "Night Train (2026)", referer: "https://player.example/embed", quality: "720", connections: 8 } });
    assert.deepEqual(env.session.peek("jobs"), { j1: { jobId: "j1", title: "Night Train (2026)", url: STREAM, startedAt: 1234 } });
    assert.deepEqual(env.session.peek("stream-progress:j1"), { phase: "starting", url: STREAM, jobId: "j1", updatedAt: 1234 });
    assert.equal(env.session.peek("active-stream-job:7"), "j1");
    assert.deepEqual(env.session.peek("engine-job:j1"), { jobId: "j1", tabId: 7, url: STREAM, title: "Night Train (2026)",
      referer: "https://player.example/embed", origin: "https://player.example" });

    // Header rule for the hosts the engine is about to fetch from.
    assert.deepEqual(await env.send({ type: "engine-headers", jobId: "j1", hosts: ["cdn.example", "", "cdn.example"] },
      senders.engine), { ok: true });
    const guard = PRIVATE_URL_CONDITIONS.map((condition, i) => ({ id: 2 + i, priority: 1, action: { type: "block" },
      condition: { ...condition, ...ENGINE_ONLY } }));
    assert.equal(guard.length, 3);
    assert.deepEqual(env.env.calls.dnr.at(-2), { removeRuleIds: [2, 3, 4], addRules: guard }, "public page: local addresses blocked");
    const rule = {
      id: 1, priority: 3,
      action: { type: "modifyHeaders", requestHeaders: [
        { header: "referer", operation: "set", value: "https://player.example/embed" },
        { header: "origin", operation: "set", value: "https://player.example" }] },
      condition: { requestDomains: ["cdn.example"], initiatorDomains: [EXT_ID], tabIds: [-1],
        resourceTypes: ["xmlhttprequest", "other"] },
    };
    assert.deepEqual(env.env.calls.dnr.at(-1), { removeRuleIds: [1], addRules: [rule] });
    await env.send({ type: "engine-headers", jobId: "j1", hosts: ["keys.example"] }, senders.engine);
    assert.deepEqual(env.env.calls.dnr.at(-1).addRules[0].condition.requestDomains, ["cdn.example", "keys.example"]);
    assert.equal(env.env.calls.dnr.at(-1).addRules[0].id, 1, "the job keeps its rule id");
    assert.equal(env.env.calls.dnr.filter((call) => call.addRules[0]?.action.type === "block").length, 1, "blocked once");
    assert.equal(env.session.peek("nextRuleId"), 5);

    // Progress.
    env.clock.now = 2000;
    await engine(env, { jobId: "j1", event: "progress", progress: { phase: "downloading", percent: 40 } });
    assert.deepEqual(env.session.peek("stream-progress:j1"), { phase: "downloading", percent: 40, jobId: "j1", updatedAt: 2000 });
    await engine(env, { jobId: "j1", event: "something-else" });

    // Finished: the engine's blob goes to Downloads.
    await engine(env, { jobId: "j1", event: "done", blobUrl: "blob:chrome-extension://x/1", filename: "Night Train (2026).mp4",
      size: 5000, qualityLabel: "720p", mode: "hls", note: "audio joined", variantUrls: ["https://cdn.example/hls/720.m3u8"] });
    assert.deepEqual(env.env.calls.downloads, [{ url: "blob:chrome-extension://x/1", filename: "Night Train (2026).mp4",
      saveAs: false, conflictAction: "uniquify" }]);
    assert.equal(env.session.peek("stream-progress:j1").phase, "finalizing");
    assert.equal(env.session.peek("stream-progress:j1").transferMode, "saving to Downloads");
    assert.deepEqual(env.session.peek("engine-download:1"), { jobId: "j1", result: { size: 5000, qualityLabel: "720p",
      mode: "hls", note: "audio joined", variantUrls: ["https://cdn.example/hls/720.m3u8"] } });

    // Download progress events that are not the end are ignored.
    await env.chrome.downloads.onChanged.fire({ id: 1, state: { current: "in_progress" } });
    await env.chrome.downloads.onChanged.fire({ id: 1, filename: { current: "x" } });
    assert.ok(env.session.peek("engine-download:1"));

    env.env.downloadItems.set(1, { id: 1, filename: "C:\\Users\\me\\Downloads\\Night Train (2026).mp4" });
    await env.chrome.downloads.onChanged.fire({ id: 1, state: { current: "complete" } });
    assert.deepEqual(await reply, { ok: true, output: "C:\\Users\\me\\Downloads\\Night Train (2026).mp4", size: 5000,
      qualityLabel: "720p", mode: "hls", note: "audio joined" });
    assert.deepEqual(env.env.calls.offscreen.at(-1), { target: "offscreen", type: "release", jobId: "j1" });
    assert.equal(env.session.peek("stream-progress:j1").phase, "complete");
    assert.equal(env.session.peek("stream-progress:j1").output, "C:\\Users\\me\\Downloads\\Night Train (2026).mp4");
    assert.deepEqual(env.env.calls.notifications, [{ id: "stream-j1", type: "basic",
      iconUrl: `chrome-extension://${EXT_ID}/icons/128.png`, title: "MP4 ready", message: "Night Train (2026).mp4" }]);
    assert.deepEqual(env.env.calls.dnr.at(-1), { removeRuleIds: [1, 2, 3, 4], addRules: [] }, "header and guard rules removed");
    assert.equal(env.env.sessionRules.size, 0);
    assert.equal(env.session.peek("engine-job:j1"), undefined);
    assert.equal(env.session.peek("engine-download:1"), undefined);
  });

  test("quality and connections come from the settings, clamped to 0..64", async () => {
    const cases = [
      [{ local: {} , msg: {} }, { quality: "1080", connections: 0 }],
      [{ local: { streamQuality: "480", connections: "4" }, msg: {} }, { quality: "480", connections: 4 }],
      [{ local: { connections: "4" }, msg: { connections: "auto" } }, { quality: "1080", connections: 0 }],
      [{ local: {}, msg: { connections: "500" } }, { quality: "1080", connections: 64 }],
      [{ local: {}, msg: { connections: "-3" } }, { quality: "1080", connections: 0 }],
      [{ local: {}, msg: { connections: "many" } }, { quality: "1080", connections: 0 }],
    ];
    for (const [{ local, msg }, expected] of cases) {
      const env = setup({ local });
      startStream(env, msg);
      const { job } = await started(env, "j1");
      assert.deepEqual({ quality: job.quality, connections: job.connections }, expected, JSON.stringify(msg));
    }
  });

  test("an untitled stream is called 'video' and uses the plain referer", async () => {
    const env = setup();
    startStream(env, { title: "", headers: {} });
    const { job } = await started(env, "j1");
    assert.equal(job.title, "video");
    assert.equal(job.referer, "https://site.example/watch");
    assert.equal(env.session.peek("engine-job:j1").origin, "");
    const none = setup();
    startStream(none, { referer: undefined });
    assert.equal((await started(none, "j1")).job.referer, "");
  });

  test("only http(s) streams are accepted", async () => {
    const env = setup();
    assert.deepEqual(await startStream(env, { url: "data:application/x-mpegurl,#EXTM3U" }),
      { ok: false, cancelled: false, error: "Only HTTP and HTTPS streams can be saved." });
    assert.equal(env.env.calls.offscreen.length, 0);
  });

  test("an existing offscreen document is reused", async () => {
    const env = setup();
    env.env.offscreenOpen = true;
    startStream(env);
    await started(env, "j1");
    assert.equal(env.env.calls.createDocument.length, 0);
  });

  test("concurrent starts create the offscreen document only once", async () => {
    const env = setup();
    await Promise.all([env.ctx.ensureOffscreen(), env.ctx.ensureOffscreen()]);
    assert.equal(env.env.calls.createDocument.length, 1);
  });
});

describe("failures", () => {
  test("an engine failure is shown as a notification and reported", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    await env.send({ type: "engine-headers", jobId: "j1", hosts: ["cdn.example"] }, senders.engine);
    await engine(env, { jobId: "j1", event: "failed", error: "This stream is DRM-protected." });
    assert.deepEqual(await reply, { ok: false, cancelled: false, error: "This stream is DRM-protected." });
    assert.deepEqual(env.session.peek("stream-progress:j1"), { phase: "failed", url: STREAM,
      error: "This stream is DRM-protected.", jobId: "j1", updatedAt: 1_000_000 });
    assert.deepEqual(env.env.calls.notifications.map((n) => [n.id, n.title, n.message]),
      [["stream-j1", "Couldn't save the video", "This stream is DRM-protected."]]);
    assert.equal(env.session.peek("engine-job:j1"), undefined);
    assert.equal(env.env.sessionRules.size, 0);
  });

  test("a failure without a message gets a generic one", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    await engine(env, { jobId: "j1", event: "failed" });
    assert.deepEqual(await reply, { ok: false, cancelled: false, error: "Could not save the stream." });
    assert.equal(env.env.calls.notifications[0].message, "");
  });

  test("events for unknown jobs are ignored", async () => {
    const env = setup();
    assert.deepEqual(await engine(env, { jobId: "nope", event: "failed", error: "x" }), { ok: true });
    assert.equal(env.env.calls.notifications.length, 0);
    assert.equal(env.session.data.size, 0);
  });

  test("the engine not answering fails the save", async () => {
    const env = setup();
    env.env.offscreenHandler = async () => undefined;
    assert.deepEqual(await startStream(env), { ok: false, cancelled: false, error: "The save engine did not start." });
    assert.equal(env.env.calls.offscreen.length, 31, "tried for about 3 s");
    assert.equal(env.session.peek("stream-progress:j1").phase, "failed");
    assert.equal(env.session.peek("engine-job:j1"), undefined);
  });

  test("the engine answering only after a few tries is fine", async () => {
    const env = setup();
    let calls = 0;
    env.env.offscreenHandler = async () => {
      calls++;
      if (calls === 1) return undefined;
      if (calls === 2) throw new Error("Could not establish connection. Receiving end does not exist.");
      return { ok: true };
    };
    startStream(env);
    await waitFor(() => calls === 3);
    await flush();
    assert.equal(env.session.peek("stream-progress:j1").phase, "starting");
  });

  test("messaging errors that persist are reported (also when they are not Error objects)", async () => {
    const env = setup();
    env.env.offscreenHandler = async () => {
      throw "port closed"; // eslint-disable-line no-throw-literal
    };
    assert.deepEqual(await startStream(env), { ok: false, cancelled: false, error: "port closed" });
    assert.equal(env.session.peek("stream-progress:j1").error, "port closed");
  });

  test("an offscreen document that cannot be created fails the save, and the next save tries again", async () => {
    const env = setup();
    const create = env.chrome.offscreen.createDocument;
    env.chrome.offscreen.createDocument = async () => {
      throw new Error("Only a single offscreen document may be created.");
    };
    assert.deepEqual(await startStream(env), { ok: false, cancelled: false,
      error: "Only a single offscreen document may be created." });
    env.chrome.offscreen.createDocument = create;
    startStream(env, { jobId: "j2" });
    await started(env, "j2");
  });

  test("Chrome refusing the finished file fails the save and releases the temporary file", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    env.env.downloadError = new Error("Download blocked");
    await engine(env, { jobId: "j1", event: "done", blobUrl: "blob:x", filename: "a.mp4", size: 1 });
    assert.deepEqual(await reply, { ok: false, cancelled: false, error: "Download blocked" });
    assert.deepEqual(env.env.calls.offscreen.at(-1), { target: "offscreen", type: "release", jobId: "j1" });
    assert.deepEqual(env.session.peek("stream-progress:j1"), { phase: "failed", url: STREAM, error: "Download blocked",
      jobId: "j1", updatedAt: 1_000_000 });
    assert.equal(env.session.peek("engine-job:j1"), undefined);
  });

  test("a non-Error download refusal, with the engine gone, is still reported", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    env.env.downloadError = "blocked";
    env.env.offscreenHandler = async () => {
      throw new Error("gone");
    };
    await engine(env, { jobId: "j1", event: "done", blobUrl: "blob:x", filename: "a.mp4", size: 1 });
    assert.deepEqual(await reply, { ok: false, cancelled: false, error: "blocked" });
    assert.equal(env.session.peek("stream-progress:j1").error, "blocked");
  });

  test("a download that is interrupted fails the save, with Chrome's reason when known", async () => {
    for (const [item, error] of [[{ error: "NETWORK_FAILED" }, "Saving to Downloads failed (NETWORK_FAILED)."],
      [{}, "Saving to Downloads failed."], [null, "Saving to Downloads failed."]]) {
      const env = setup();
      const reply = startStream(env);
      await started(env, "j1");
      await engine(env, { jobId: "j1", event: "done", blobUrl: "blob:x", filename: "a.mp4", size: 1 });
      if (item) env.env.downloadItems.set(1, item);
      await env.chrome.downloads.onChanged.fire({ id: 1, state: { current: "interrupted" } });
      assert.deepEqual(await reply, { ok: false, cancelled: false, error });
      assert.equal(env.session.peek("stream-progress:j1").phase, "failed");
      assert.equal(env.session.peek("engine-job:j1"), undefined);
      assert.equal(env.env.calls.notifications.length, 0);
    }
  });

  test("a finished download Chrome no longer knows about is reported as saved to Downloads", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    await engine(env, { jobId: "j1", event: "done", blobUrl: "blob:x", filename: "a.mp4", size: 1 });
    env.env.offscreenHandler = async () => {
      throw new Error("engine closed");
    };
    await env.chrome.downloads.onChanged.fire({ id: 1, state: { current: "complete" } });
    assert.deepEqual(await reply, { ok: true, output: "", size: 1, note: "" });
    assert.equal(env.env.calls.notifications[0].message, "Saved to Downloads");
  });

  test("downloads that are not the engine's are ignored", async () => {
    const env = setup();
    await env.chrome.downloads.onChanged.fire({ id: 42, state: { current: "complete" } });
    assert.equal(env.env.calls.offscreen.length, 0);
    assert.equal(env.env.calls.notifications.length, 0);
  });

  test("a header rule that cannot be removed does not block the cleanup", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    await env.send({ type: "engine-headers", jobId: "j1", hosts: ["cdn.example"] }, senders.engine);
    env.chrome.declarativeNetRequest.updateSessionRules = async () => {
      throw new Error("rule gone");
    };
    await engine(env, { jobId: "j1", event: "failed", error: "x" });
    assert.equal((await reply).ok, false);
    assert.equal(env.session.peek("engine-job:j1"), undefined);
  });
});

describe("header and guard rules", () => {
  async function headers(job, hosts, setupOptions) {
    const env = setup(setupOptions);
    if (job) env.session.put("engine-job:j1", job);
    const reply = await env.send({ type: "engine-headers", jobId: "j1", hosts }, senders.engine);
    assert.deepEqual(reply, { ok: true });
    return env;
  }
  const headerRule = (env) => env.env.calls.dnr.find((call) => call.addRules[0]?.action.type === "modifyHeaders")?.addRules[0];
  const guardRules = (env) => env.env.calls.dnr.find((call) => call.addRules[0]?.action.type !== "modifyHeaders")?.addRules;
  const guardRule = (env) => guardRules(env)?.[0];

  test("an unknown job is refused, so the engine does not start fetching", async () => {
    const env = setup();
    assert.deepEqual(await env.send({ type: "engine-headers", jobId: "j1", hosts: ["cdn.example"] }, senders.engine), { ok: false });
    assert.equal(env.env.calls.dnr.length, 0);
  });

  test("without an http(s) referer: no header rule, but local addresses are blocked", async () => {
    for (const job of [{ jobId: "j1" }, { jobId: "j1", referer: "" }, { jobId: "j1", referer: "chrome://newtab/" }]) {
      const env = await headers(job, ["cdn.example"]);
      assert.equal(headerRule(env), undefined, JSON.stringify(job));
      assert.deepEqual(guardRules(env).map((rule) => [rule.action.type, rule.condition]),
        PRIVATE_URL_CONDITIONS.map((condition) => ["block", { ...condition, ...ENGINE_ONLY }]), JSON.stringify(job));
    }
  });

  test("a private page gets an allow rule for its own hosts instead of a block", async () => {
    for (const referer of ["http://192.168.1.20:8096/web/", "http://nas.local/", "http://[::1]:8080/"]) {
      const env = await headers({ jobId: "j1", referer }, ["192.168.1.20", "nas.local"]);
      assert.deepEqual(guardRule(env), { id: 2, priority: 2, action: { type: "allow" },
        condition: { requestDomains: ["192.168.1.20", "nas.local"], initiatorDomains: [EXT_ID], tabIds: [-1],
          resourceTypes: ["xmlhttprequest", "other"] } }, referer);
      assert.ok(headerRule(env).priority > guardRule(env).priority, "the allow rule does not switch headers off");
    }
  });

  test("a registrable name that looks local is still a public page", async () => {
    const env = await headers({ jobId: "j1", referer: "https://fritz.box/watch" }, ["cdn.example"]);
    assert.equal(guardRule(env).action.type, "block");
  });

  test("the origin falls back to the referer's origin when missing or not http(s)", async () => {
    for (const origin of [undefined, "", "null"]) {
      const env = await headers({ jobId: "j1", referer: "https://site.example/a/b?c", origin }, ["cdn.example"]);
      assert.deepEqual(headerRule(env).action.requestHeaders[1],
        { header: "origin", operation: "set", value: "https://site.example" });
    }
  });

  test("hosts must be a list and are capped at 200", async () => {
    let env = await headers({ jobId: "j1", referer: "https://site.example/" }, "cdn.example");
    assert.deepEqual(headerRule(env).condition.requestDomains, []);
    env = await headers({ jobId: "j1", referer: "https://site.example/" },
      Array.from({ length: 300 }, (_, i) => `h${i}.example`));
    assert.equal(headerRule(env).condition.requestDomains.length, 200);
  });

  test("rule ids continue from the stored counter (they survive a worker restart)", async () => {
    const env = await headers({ jobId: "j1", referer: "https://site.example/" }, ["a.example"], { session: { nextRuleId: 7 } });
    assert.equal(headerRule(env).id, 7);
    assert.deepEqual(guardRules(env).map((rule) => rule.id), [8, 9, 10]);
    assert.equal(env.session.peek("nextRuleId"), 11);
    assert.equal(env.session.peek("engine-job:j1").ruleId, 7);
    assert.equal(env.session.peek("engine-job:j1").guarded, true);
  });

  test("a block rule that cannot be added fails the request; a header or allow rule does not", async () => {
    const failing = (type) => (env) => {
      const update = env.chrome.declarativeNetRequest.updateSessionRules;
      env.chrome.declarativeNetRequest.updateSessionRules = async (change) => {
        if (change.addRules?.[0]?.action.type === type) throw new Error("too many rules");
        return update(change);
      };
    };
    const send = async (referer, breakRule) => {
      const env = setup();
      env.session.put("engine-job:j1", { jobId: "j1", referer });
      breakRule(env);
      return { env, reply: await env.send({ type: "engine-headers", jobId: "j1", hosts: ["a.example"] }, senders.engine) };
    };
    let { env, reply } = await send("https://site.example/", failing("block"));
    assert.deepEqual(reply, { ok: false });
    assert.equal(env.session.peek("engine-job:j1").guarded, undefined, "a later call tries again");
    ({ reply } = await send("https://site.example/", failing("modifyHeaders")));
    assert.deepEqual(reply, { ok: true });
    ({ reply } = await send("http://10.0.0.2/", failing("allow")));
    assert.deepEqual(reply, { ok: true });
  });
});

describe("cancelling", () => {
  test("cancels the running stream through the engine; later progress is ignored", async () => {
    const env = setup();
    const reply = startStream(env);
    await started(env, "j1");
    assert.deepEqual(await env.send({ type: "cancel", jobId: "j1" }), { ok: true });
    assert.deepEqual(env.env.calls.offscreen.at(-1), { target: "offscreen", type: "cancel", jobId: "j1" });
    const before = env.session.peek("stream-progress:j1");
    await engine(env, { jobId: "j1", event: "progress", progress: { phase: "downloading", percent: 90 } });
    assert.deepEqual(env.session.peek("stream-progress:j1"), before);
    await engine(env, { jobId: "j1", event: "failed", cancelled: true, error: "Cancelled." });
    assert.deepEqual(await reply, { ok: false, cancelled: true, error: "Cancelled." });
    assert.equal(env.session.peek("stream-progress:j1").phase, "cancelled");
    assert.equal(env.env.calls.notifications.length, 0, "no notification for a cancel");

    // The id is free again: a retry with the same id is not refused.
    env.env.calls.offscreen.length = 0;
    startStream(env);
    await started(env, "j1");
  });

  test("cancels the tab's active job when no id is given", async () => {
    const env = setup();
    env.session.put("active-stream-job:7", "j5");
    env.session.put("engine-job:j5", { jobId: "j5" });
    assert.deepEqual(await env.send({ type: "cancel", tabId: 7 }), { ok: true });
    assert.deepEqual(env.env.calls.offscreen.at(-1), { target: "offscreen", type: "cancel", jobId: "j5" });
    assert.deepEqual(await env.send({ type: "cancel", tabId: 8 }), { ok: false });
  });

  test("a job cancelled before it starts never reaches the engine", async () => {
    const env = setup();
    assert.deepEqual(await env.send({ type: "cancel", jobId: "j1" }), { ok: true });
    assert.equal(env.env.calls.offscreen.length, 0, "no engine job, nothing to tell the engine");
    assert.deepEqual(await startStream(env), { ok: false, cancelled: true, error: "Cancelled." });
    assert.equal(env.env.calls.offscreen.length, 0);
    assert.equal(env.session.peek("jobs"), undefined);
  });

  test("cancelling a batch also cancels the stream it is saving; engine errors are ignored", async () => {
    const env = setup();
    env.session.put("batch:b1", "s1");
    env.session.put("engine-job:s1", { jobId: "s1" });
    env.env.offscreenOpen = true;
    env.env.offscreenHandler = async () => {
      throw new Error("engine gone");
    };
    assert.deepEqual(await env.send({ type: "cancel", jobId: "b1" }), { ok: true });
    assert.ok(env.env.calls.offscreen.every((m) => m.type === "cancel" && m.jobId === "s1"));
  });
});

describe("'download all'", () => {
  test("saves files first, then the master, skipping renditions the master already covered", async () => {
    const env = setup();
    env.session.put("tab:7", {
      rendition: { url: "https://cdn.example/hls/720.m3u8?sig=2", kind: "playlist", seenAt: 2 },
      master: { url: "https://cdn.example/hls/index.m3u8", kind: "playlist", role: "master", seenAt: 3, title: "Master title" },
      other: { url: "https://cdn.example/other.m3u8", kind: "playlist", seenAt: 1, referer: "https://other.example/" },
      seg: { url: "https://cdn.example/seg.m4s", kind: "segment" },
      file: { url: "https://cdn.example/trailer.mp4", kind: "video" },
    });
    autoEngine(env, (job) => (job.url.includes("other") ? { event: "failed", error: "DRM" }
      : { event: "done", variantUrls: ["https://cdn.example/hls/720.m3u8?sig=1"] }));
    const reply = await env.send({ type: "downloadAll", tabId: 7, title: "Page title", referer: "https://site.example/",
      jobId: "b1", streamQuality: "480", connections: "6" });
    assert.deepEqual(reply, { results: [
      { url: "https://cdn.example/trailer.mp4", ok: true },
      { url: "https://cdn.example/hls/index.m3u8", ok: true, output: "/dl/Master title.mp4", size: 100,
        qualityLabel: "720p", mode: "hls" },
      { url: "https://cdn.example/other.m3u8", ok: false, cancelled: false, error: "DRM" },
      { url: "https://cdn.example/hls/720.m3u8?sig=2", ok: true, skipped: true },
    ] });
    assert.equal(env.env.calls.downloads[0].filename, "Page title.mp4");
    const starts = env.env.calls.offscreen.filter((m) => m.type === "start").map((m) => m.job);
    assert.deepEqual(starts.map((job) => [job.jobId, job.url, job.title, job.referer, job.quality, job.connections]), [
      ["uuid-1", "https://cdn.example/hls/index.m3u8", "Master title", "https://site.example/", "480", 6],
      ["uuid-2", "https://cdn.example/other.m3u8", "Page title", "https://other.example/", "480", 6],
    ]);
    assert.equal(env.session.peek("batch:b1"), undefined, "batch pointer removed at the end");
  });

  test("a master playlist found by its file name sorts before other playlists", async () => {
    const env = setup();
    env.session.put("tab:7", {
      a: { url: "https://cdn.example/a.m3u8", kind: "playlist", seenAt: 1 },
      m: { url: "https://cdn.example/x/MASTER.m3u8", kind: "playlist", seenAt: 5 },
      b: { url: "https://cdn.example/b.m3u8", kind: "playlist" },
    });
    autoEngine(env);
    const { results } = await env.send({ type: "downloadAll", tabId: 7, jobId: "b1" });
    assert.deepEqual(results.map((r) => r.url), ["https://cdn.example/x/MASTER.m3u8", "https://cdn.example/b.m3u8",
      "https://cdn.example/a.m3u8"]);
  });

  test("the batch follows its current stream, and cancelling it stops the rest", async () => {
    const env = setup();
    env.session.put("tab:7", {
      a: { url: "https://cdn.example/a.m3u8", kind: "playlist", seenAt: 1 },
      b: { url: "https://cdn.example/b.m3u8", kind: "playlist", seenAt: 2 },
      c: { url: "https://cdn.example/c.mp4", kind: "video", seenAt: 3 },
    });
    autoEngine(env, () => ({ event: "done" }));
    const realHandler = env.env.offscreenHandler;
    env.env.offscreenHandler = async (msg) => (msg.type === "start" ? { ok: true } : realHandler(msg));
    const reply = env.send({ type: "downloadAll", tabId: 7, title: "T", jobId: "b1" });
    await waitFor(() => env.env.calls.downloads.length === 1 && env.env.calls.offscreen.some((m) => m.type === "start"));
    assert.equal(env.session.peek("batch:b1"), "uuid-1");
    await engine(env, { jobId: "uuid-1", event: "progress", progress: { phase: "downloading" } });
    assert.deepEqual(await env.send({ type: "streamProgress", jobId: "b1" }),
      { phase: "downloading", jobId: "uuid-1", updatedAt: 1_000_000 });
    assert.deepEqual(await env.send({ type: "cancel", jobId: "b1" }), { ok: true });
    assert.deepEqual(await reply, { results: [
      { url: "https://cdn.example/c.mp4", ok: true },
      { url: "https://cdn.example/a.m3u8", ok: false, cancelled: true, error: "Cancelled." },
      { url: "https://cdn.example/b.m3u8", ok: false, cancelled: true, error: "Cancelled." },
    ] });
  });

  test("files without a time stay in list order and a failing file is reported, even with no error value", async () => {
    const env = setup();
    env.session.put("tab:7", {
      a: { url: "https://cdn.example/a.mp4", kind: "video" },
      b: { url: "https://cdn.example/b.mp4", kind: "video" },
      p1: { url: "https://cdn.example/p1.m3u8", kind: "playlist" },
      p2: { url: "https://cdn.example/p2.m3u8", kind: "playlist", seenAt: 4 },
      p3: { url: "https://cdn.example/p3.m3u8", kind: "playlist" },
    });
    env.chrome.downloads.download = async () => {
      throw undefined; // eslint-disable-line no-throw-literal
    };
    autoEngine(env, () => ({ event: "failed", error: "nope" }));
    const { results } = await env.send({ type: "downloadAll", tabId: 7, jobId: "b1" });
    assert.deepEqual(results.map((r) => r.url), ["https://cdn.example/a.mp4", "https://cdn.example/b.mp4",
      "https://cdn.example/p1.m3u8", "https://cdn.example/p3.m3u8", "https://cdn.example/p2.m3u8"]);
    assert.deepEqual(results[0], { url: "https://cdn.example/a.mp4", ok: false, cancelled: false, error: "undefined" });
  });

  test("an empty tab saves nothing; a storage failure is reported", async () => {
    const env = setup();
    assert.deepEqual(await env.send({ type: "downloadAll", tabId: 7, jobId: "b1" }), { results: [] });
    env.chrome.storage.session.get = async () => {
      throw new Error("storage gone");
    };
    assert.deepEqual(await env.send({ type: "downloadAll", tabId: 7, jobId: "b1" }), { error: "storage gone" });
    env.chrome.storage.session.get = async () => {
      throw undefined; // eslint-disable-line no-throw-literal
    };
    assert.deepEqual(await env.send({ type: "downloadAll", tabId: 7, jobId: "b1" }), { error: "undefined" });
  });
});

describe("the job list across retries", () => {
  test("a retry replaces failed or cancelled attempts at the same URL, and keeps others", async () => {
    const env = setup({ now: 50 });
    env.session.put("jobs", {
      failed: { jobId: "failed", url: STREAM, startedAt: 1 },
      cancelled: { jobId: "cancelled", url: STREAM, startedAt: 2 },
      complete: { jobId: "complete", url: STREAM, startedAt: 3 },
      running: { jobId: "running", url: STREAM, startedAt: 4 },
      elsewhere: { jobId: "elsewhere", url: "https://cdn.example/other.m3u8", startedAt: 5 },
      j1: { jobId: "j1", url: STREAM, startedAt: 6 },
    });
    env.session.put("stream-progress:failed", { phase: "failed" });
    env.session.put("stream-progress:cancelled", { phase: "cancelled" });
    env.session.put("stream-progress:complete", { phase: "complete" });
    env.session.put("stream-progress:elsewhere", { phase: "failed" });
    await env.ctx.registerJob("j1", "Title", STREAM);
    assert.deepEqual(Object.keys(env.session.peek("jobs")).sort(), ["complete", "elsewhere", "j1", "running"]);
    assert.equal(env.session.peek("jobs").j1.startedAt, 6, "re-registering keeps the start time");
    assert.equal(env.session.peek("stream-progress:failed"), undefined);
    assert.equal(env.session.peek("stream-progress:cancelled"), undefined);
  });

  // BUG: listJobs() reads the job list outside the serialize queue and later writes the pruned copy back
  // inside it, so a job registered in between (a save started while the popup polls "jobs") is lost.
  test("regression: pruning expired jobs does not drop a job registered at the same time", async () => {
    const KEEP = 30 * 60 * 1000;
    const env = setup({ now: 10 * KEEP });
    env.session.put("jobs", { old: { jobId: "old", url: "u0", startedAt: 1 } });
    env.session.put("stream-progress:old", { phase: "complete", updatedAt: 0 });
    await Promise.all([
      env.send({ type: "jobs", tabId: 1 }),
      env.ctx.registerJob("new", "New", "https://cdn.example/new.m3u8"),
    ]);
    assert.deepEqual(Object.keys(env.session.peek("jobs")), ["new"]);
  });

  test("jobs without an id are not tracked", async () => {
    const env = setup();
    await env.ctx.registerJob("", "t", "u");
    await env.ctx.setStreamProgress("", { phase: "x" }, 7);
    assert.equal(env.session.data.size, 0);
  });
});

describe("after a service-worker restart", () => {
  test("a finished download is still recorded and announced for a job the new worker never started", async () => {
    const env = setup({ session: {
      "engine-download:3": { jobId: "j1", result: { size: 10, qualityLabel: "1080p", mode: "dash", note: "" } },
      "engine-job:j1": { jobId: "j1", tabId: 4, url: STREAM, ruleId: 2 },
    } });
    env.env.downloadItems.set(3, { id: 3, filename: "/home/me/Downloads/Film.mp4" });
    await env.chrome.downloads.onChanged.fire({ id: 3, state: { current: "complete" } });
    assert.equal(env.session.peek("stream-progress:j1").phase, "complete");
    assert.equal(env.session.peek("stream-progress:j1").transferMode, "dash");
    assert.equal(env.session.peek("active-stream-job:4"), "j1");
    assert.equal(env.env.calls.notifications[0].message, "Film.mp4");
    assert.deepEqual(env.env.calls.dnr, [{ removeRuleIds: [2, 3, 4, 5], addRules: [] }]);
    assert.equal(env.session.peek("engine-job:j1"), undefined);
    assert.ok(env.env.calls.createDocument.length === 1, "the engine is woken to release its temporary file");
  });

  test("a download whose engine job is already gone still completes the progress record", async () => {
    const env = setup({ session: { "engine-download:3": { jobId: "j1", result: { size: 10 } } } });
    await env.chrome.downloads.onChanged.fire({ id: 3, state: { current: "interrupted" } });
    assert.deepEqual(env.session.peek("stream-progress:j1"), { phase: "failed", url: undefined,
      error: "Saving to Downloads failed.", jobId: "j1", updatedAt: 1_000_000 });
    assert.deepEqual(Object.keys(Object.fromEntries(env.session.data)).filter((k) => k.startsWith("active-")), []);
  });

  test("engine events for a job started before the restart still update its progress", async () => {
    const env = setup({ session: { "engine-job:j1": { jobId: "j1", tabId: 4, url: STREAM } } });
    await engine(env, { jobId: "j1", event: "progress", progress: { phase: "merging" } });
    assert.equal(env.session.peek("stream-progress:j1").phase, "merging");
    await engine(env, { jobId: "j1", event: "failed", error: "boom" });
    assert.equal(env.session.peek("stream-progress:j1").phase, "failed");
    assert.equal(env.env.calls.notifications.length, 1);
  });
});

describe("the serialize queue", () => {
  test("keeps running after a queued task fails", async () => {
    const env = setup();
    const order = [];
    const failing = env.evaluate("serialize")(async () => {
      order.push("a");
      throw new Error("x");
    });
    const next = env.evaluate("serialize")(async () => order.push("b"));
    await assert.rejects(failing, /x/);
    await next;
    assert.deepEqual(order, ["a", "b"]);
  });

  test("runs tasks one at a time, in order", async () => {
    const env = setup();
    const order = [];
    let release;
    const first = env.evaluate("serialize")(() => new Promise((resolve) => {
      order.push("first:start");
      release = () => {
        order.push("first:end");
        resolve();
      };
    }));
    const second = env.evaluate("serialize")(async () => order.push("second"));
    await flush(3);
    assert.deepEqual(order, ["first:start"]);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first:start", "first:end", "second"]);
  });
});
