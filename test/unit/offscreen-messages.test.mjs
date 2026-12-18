// offscreen.js message protocol: who may talk to it, start/cancel/status/release, and blob URL lifetime.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EXT_ID, fragment, initSegment, loadEngine } from "../helpers/fake-offscreen-env.mjs";

const env = await loadEngine();
const CDN = "https://cdn.example.com/m";
const PAGE = "https://site.example.com/watch";

beforeEach(() => env.reset());

function serveTrack({ slow = false } = {}) {
  env.serve(`${CDN}/init.mp4`, initSegment());
  env.serve(`${CDN}/a.m4s`, fragment(), slow ? { delay: 10000 } : {});
  env.serve(`${CDN}/index.m3u8`, ["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:2,", "a.m4s", "#EXT-X-ENDLIST"].join("\n"));
  return `${CDN}/index.m3u8`;
}

test("messages not addressed to the engine, or from elsewhere, are ignored", async () => {
  const before = env.messages.length;
  for (const [message, sender] of [
    [null, { id: EXT_ID }],
    [{ type: "status" }, { id: EXT_ID }],
    [{ target: "popup", type: "status" }, { id: EXT_ID }],
    [{ target: "offscreen", type: "status" }, { id: "another-extension" }],
    [{ target: "offscreen", type: "start", job: { jobId: "x", url: serveTrack() } }, {}],
    [{ target: "offscreen", type: "unknown" }, { id: EXT_ID }],
  ]) {
    const { returned, response } = await env.dispatch(message, sender);
    assert.equal(returned, undefined);
    assert.equal(response, undefined);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(env.messages.length, before, "nothing started");
});

test("status lists running, finished and stored jobs; release frees the file", async () => {
  const empty = await env.dispatch({ target: "offscreen", type: "status" });
  assert.equal(empty.returned, true, "answers asynchronously");
  assert.deepEqual(empty.response, { running: [], finished: [], stored: [] });

  const result = await env.run({ jobId: "keep", url: serveTrack(), referer: PAGE, title: "t" });
  assert.equal(result.final.event, "done");
  const status = await env.dispatch({ target: "offscreen", type: "status" });
  assert.deepEqual(status.response, { running: [], finished: ["keep"], stored: ["keep"] });

  const released = await env.dispatch({ target: "offscreen", type: "release", jobId: "keep" });
  assert.equal(released.returned, true);
  assert.deepEqual(released.response, { ok: true });
  assert.deepEqual(env.blobUrls.revoked, [result.final.blobUrl]);
  const after = await env.dispatch({ target: "offscreen", type: "status" });
  assert.deepEqual(after.response, { running: [], finished: [], stored: [] });

  // releasing again, or an unknown job, is harmless and revokes nothing
  assert.deepEqual((await env.dispatch({ target: "offscreen", type: "release", jobId: "keep" })).response, { ok: true });
  assert.equal(env.blobUrls.revoked.length, 1);
});

test("a running job shows in status until it is cancelled; cancelling an unknown job is harmless", async () => {
  const url = serveTrack({ slow: true });
  const finished = env.run({ jobId: "slow", url, referer: PAGE, title: "t" });
  for (let i = 0; i < 100 && !env.messages.some((m) => m.jobId === "slow" && m.progress?.phase === "saving"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const status = await env.dispatch({ target: "offscreen", type: "status" });
  assert.deepEqual(status.response.running, ["slow"]);
  assert.deepEqual(status.response.stored, ["slow"]);

  assert.deepEqual((await env.dispatch({ target: "offscreen", type: "cancel", jobId: "nope" })).response, { ok: true });
  const cancel = await env.dispatch({ target: "offscreen", type: "cancel", jobId: "slow" });
  assert.deepEqual(cancel.response, { ok: true });
  const result = await finished;
  assert.equal(result.final.cancelled, true);
  const after = await env.dispatch({ target: "offscreen", type: "status" });
  assert.deepEqual(after.response, { running: [], finished: [], stored: [] });
});
