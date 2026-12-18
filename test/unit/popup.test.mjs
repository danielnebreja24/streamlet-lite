// popup.js flows: opening the popup, saving one source, Download all, live progress, other pages'
// downloads, Cancel/Remove and the settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deferred, flush, loadPopup } from "../helpers/fake-chrome-ui.mjs";

const VIDEO = { url: "https://cdn.example/v/clip.mp4", kind: "video", type: "video/mp4", size: 4096 };
const AUDIO = { url: "https://cdn.example/a/song.mp3", kind: "audio", size: 1024 };
const STREAM = { url: "https://cdn.example/hls/master.m3u8", kind: "playlist", title: "Night Train" };

// Answers streamProgress polls from a list (the last answer repeats); an Error entry is thrown.
function progressQueue(...answers) {
  return () => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  };
}

// --- opening the popup ---------------------------------------------------------------------------

test("no active tab: the popup stays on its loading text and asks nothing", async () => {
  const env = await loadPopup({ tab: null });
  assert.equal(env.$("summary").textContent, "Looking for media on this page…");
  assert.equal(env.sent.length, 0);
});

test("a worker from an older build asks the user to reload the extension", async () => {
  const message = "Streamlet Lite was updated. Open the extensions page, click Reload on Streamlet Lite, " +
    "then reopen this popup.";
  const stale = await loadPopup({ respond: { build: { build: -1 } }, items: [VIDEO] });
  assert.equal(stale.$("summary").textContent, message);
  assert.deepEqual(stale.sent.map((m) => m.type), ["build"]);
  assert.equal(stale.rows().length, 0);

  const asleep = await loadPopup({ respond: { build: () => { throw new Error("no receiver"); } } });
  assert.equal(asleep.$("summary").textContent, message);
});

test("no sources: says so, hides Download all and hints to press play", async () => {
  const env = await loadPopup({ items: [{ url: "https://cdn.example/s1.ts", kind: "segment" }] });
  assert.equal(env.$("summary").textContent, "No downloadable video or audio sources found.");
  assert.equal(env.rows().length, 0);
  assert.equal(env.$("downloadAll").hidden, true);
  assert.equal(env.$("note").hidden, false);
  assert.equal(env.$("note").textContent,
    "Press play on the video, then reopen this popup — files are detected as they load.");
  assert.deepEqual(env.sent, [{ type: "build" }, { type: "list", tabId: 7 }, { type: "jobs", tabId: 7 }]);
});

// --- settings ------------------------------------------------------------------------------------

test("settings start at 1080p / Automatic and are saved when changed", async () => {
  const env = await loadPopup();
  const quality = env.$("streamQuality");
  const connections = env.$("connections");
  assert.equal(quality.value, "1080");
  assert.equal(connections.value, "auto");
  quality.value = "720";
  quality.dispatchEvent(new env.window.Event("change"));
  connections.value = "32";
  connections.dispatchEvent(new env.window.Event("change"));
  await flush();
  assert.deepEqual(env.stored, [{ streamQuality: "720" }, { connections: "32" }]);
});

test("saved settings are restored and sent with a download", async () => {
  const env = await loadPopup({ storage: { streamQuality: "smallest", connections: "64" }, items: [VIDEO],
    respond: { download: { ok: true } } });
  assert.equal(env.$("streamQuality").value, "smallest");
  assert.equal(env.$("connections").value, "64");
  env.click(env.rows()[0].button);
  await flush();
  const [message] = env.ofType("download");
  assert.equal(message.streamQuality, "smallest");
  assert.equal(message.connections, "64");
});

// --- one source ----------------------------------------------------------------------------------

test("Download saves one file and shows where it went", async () => {
  const reply = deferred();
  const env = await loadPopup({
    items: [{ ...VIDEO, title: "Clip title", referer: "https://embed.example/", headers: { Origin: "x" } }],
    respond: { download: () => reply.promise },
  });
  const row = env.rows()[0];
  env.click(row.button);
  assert.equal(row.button.textContent, "Starting…");
  assert.equal(row.button.disabled, true);
  assert.equal(row.remove.hidden, true);
  assert.deepEqual(env.ofType("download"), [{
    type: "download", url: VIDEO.url, mediaType: "video/mp4", kind: "video", title: "Clip title",
    referer: "https://embed.example/", headers: { Origin: "x" }, jobId: "job-1", tabId: 7,
    streamQuality: "1080", connections: "auto",
  }]);
  assert.deepEqual(env.ofType("streamProgress"), [{ type: "streamProgress", jobId: "job-1", tabId: 7 }]);
  await flush();
  await env.clock.advance(500);
  assert.equal(env.ofType("streamProgress").length, 2, "polls while the save runs");

  reply.resolve({ ok: true, output: "/Downloads/clip.mp4", size: 2048, qualityLabel: "720p", mode: "8 connections",
    note: "audio kept" });
  await flush();
  assert.equal(row.button.textContent, "Saved ✓");
  assert.equal(row.button.disabled, true);
  assert.equal(row.meta.textContent, "Saved 2.0 KB to Downloads · 720p · 8 connections · audio kept");
  assert.equal(row.meta.title, "/Downloads/clip.mp4");
  await env.clock.advance(5000);
  assert.equal(env.ofType("streamProgress").length, 2, "polling stopped");
});

test("Download falls back to the tab's title and URL", async () => {
  const env = await loadPopup({ items: [VIDEO], respond: { download: { ok: true } } });
  env.click(env.rows()[0].button);
  await flush();
  const [message] = env.ofType("download");
  assert.equal(message.title, "Example tab");
  assert.equal(message.referer, "https://site.example/watch");
  assert.equal(env.rows()[0].button.textContent, "Started ✓");
});

test("a failed download shows the reason, can be retried and removed", async () => {
  let answer = { ok: false, error: "HTTP 403" };
  const env = await loadPopup({ items: [VIDEO, AUDIO], respond: { download: () => answer } });
  const row = env.rows()[0];
  env.click(row.button);
  await flush();
  assert.equal(row.button.textContent, "Failed — retry");
  assert.equal(row.button.disabled, false);
  assert.equal(row.button.title, "HTTP 403");
  assert.equal(row.meta.textContent, "HTTP 403");
  assert.ok(row.meta.classList.contains("error"));
  assert.equal(row.remove.hidden, false);

  answer = undefined;
  env.click(row.button);
  assert.ok(!row.meta.classList.contains("error"), "retry clears the error");
  await flush();
  assert.equal(row.button.title, "Download failed.");
  assert.equal(row.meta.textContent, "Download failed. Please retry.");
  assert.equal(env.ofType("download")[1].jobId, "job-2", "each try is a new job");
});

test("a thrown message error is shown on the row", async () => {
  let error = new Error("The message port closed.");
  const env = await loadPopup({ items: [VIDEO], respond: { download: () => { throw error; } } });
  const row = env.rows()[0];
  env.click(row.button);
  await flush();
  assert.equal(row.meta.textContent, "The message port closed.");
  error = "plain string";
  env.click(row.button);
  await flush();
  assert.equal(row.meta.textContent, "plain string");
});

test("Save MP4 follows the job's progress and can be cancelled", async () => {
  const reply = deferred();
  const queue = progressQueue(
    { jobId: "job-1", url: STREAM.url, phase: "starting" },
    { jobId: "job-1", url: "https://cdn.example/hls/720.m3u8", phase: "saving", percent: 25 },
    new Error("worker busy"),
    { jobId: "job-1", url: STREAM.url, phase: "cancelled" },
  );
  const env = await loadPopup({
    items: [VIDEO, STREAM],
    respond: { download: () => reply.promise, streamProgress: (m) => (m.jobId ? queue() : undefined) },
  });

  const row = env.rows().find((r) => r.button.textContent === "Save MP4");
  env.click(row.button);
  assert.equal(row.button.textContent, "Joining…");
  await flush();
  assert.equal(row.button.textContent, "Analyzing…");
  assert.equal(row.cancel.hidden, false);

  await env.clock.advance(500);
  assert.equal(row.button.textContent, "25%", "progress for a rendition URL lands on the stream row");

  env.click(row.cancel);
  assert.equal(row.cancel.disabled, true);
  assert.equal(row.cancel.textContent, "Cancelling…");
  assert.deepEqual(env.ofType("cancel"), [{ type: "cancel", jobId: "job-1", tabId: 7 }]);

  await env.clock.advance(500); // the poll that fails is ignored
  assert.equal(row.button.textContent, "25%");
  await env.clock.advance(500);
  assert.equal(row.button.textContent, "Cancelled — retry");
  assert.equal(row.meta.textContent, "Cancelled.");
  const polls = env.ofType("streamProgress").filter((m) => m.jobId).length;
  await env.clock.advance(2000);
  assert.equal(env.ofType("streamProgress").filter((m) => m.jobId).length, polls, "a finished job stops polling");

  reply.resolve({ ok: false, cancelled: true });
  await flush();
  assert.equal(row.button.textContent, "Cancelled — retry");

  // Retrying resets the Cancel button.
  env.click(row.button);
  assert.equal(row.cancel.disabled, false);
  assert.equal(row.cancel.textContent, "Cancel");
});

test("progress for an unknown URL is not shown on a plain file's row", async () => {
  const reply = deferred();
  const env = await loadPopup({
    items: [VIDEO],
    respond: {
      download: () => reply.promise,
      streamProgress: { jobId: "job-1", url: "https://elsewhere.example/x.mp4", phase: "saving", percent: 50 },
    },
  });
  const row = env.rows()[0];
  env.click(row.button);
  await flush();
  assert.equal(row.button.textContent, "Starting…");
  reply.resolve({ ok: true });
  await flush();
});

test("a progress poll still in flight when the save ends does not poll again", async () => {
  const reply = deferred();
  const progress = deferred();
  const env = await loadPopup({
    items: [VIDEO],
    respond: { download: () => reply.promise, streamProgress: (m) => (m.jobId ? progress.promise : undefined) },
  });
  const row = env.rows()[0];
  env.click(row.button);
  reply.resolve({ ok: true, output: "/d/clip.mp4" });
  await flush();
  assert.equal(row.button.textContent, "Saved ✓");
  progress.resolve(undefined);
  await env.clock.advance(2000);
  assert.equal(env.ofType("streamProgress").length, 1);
  assert.equal(row.button.textContent, "Saved ✓");
});

// BUG: watchProgress only checks `stopped` before sending a poll. A progress answer that arrives after
// the download reply was shown is still rendered, so the finished row goes back to "37%" (busy, with
// Cancel showing) and stays there, because the next poll then stops.
test("regression: a late progress answer doesn't overwrite the finished result", async () => {
  const reply = deferred();
  const progress = deferred();
  const env = await loadPopup({
    items: [VIDEO],
    respond: { download: () => reply.promise, streamProgress: (m) => (m.jobId ? progress.promise : undefined) },
  });
  const row = env.rows()[0];
  env.click(row.button);
  reply.resolve({ ok: true, output: "/d/clip.mp4" });
  await flush();
  progress.resolve({ jobId: "job-1", url: VIDEO.url, phase: "saving", percent: 37 });
  await env.clock.advance(2000);
  assert.equal(row.button.textContent, "Saved ✓");
  assert.equal(row.cancel.hidden, true);
});

// --- Remove --------------------------------------------------------------------------------------

test("Remove takes a source off the list and updates the summary", async () => {
  const env = await loadPopup({
    items: [VIDEO, AUDIO],
    respond: { download: { ok: false, error: "nope" }, remove: () => { throw new Error("gone"); } },
  });
  const [first, second] = env.rows();
  env.click(first.button);
  await flush();
  env.click(first.remove);
  assert.equal(first.remove.disabled, true);
  assert.deepEqual(env.ofType("remove"), [{ type: "remove", tabId: 7, url: VIDEO.url, jobId: "job-1" }]);
  assert.equal(env.rows().length, 1);
  assert.equal(env.$("summary").textContent, "1 video or audio source found on this page");
  assert.equal(env.$("downloadAll").hidden, false);

  env.click(second.remove);
  await flush();
  assert.deepEqual(env.ofType("remove")[1], { type: "remove", tabId: 7, url: AUDIO.url });
  assert.equal(env.$("summary").textContent, "No downloadable video or audio sources found.");
  assert.equal(env.$("downloadAll").hidden, true);
});

// --- Download all --------------------------------------------------------------------------------

test("Download all saves every source and reports each result", async () => {
  const reply = deferred();
  const env = await loadPopup({
    items: [VIDEO, STREAM, AUDIO],
    respond: {
      downloadAll: () => reply.promise,
      streamProgress: (m) => (m.jobId
        ? { jobId: m.jobId, url: "https://cdn.example/hls/720.m3u8", phase: "saving", percent: 10 }
        : undefined),
    },
  });
  const all = env.$("downloadAll");
  env.click(all);
  assert.equal(all.disabled, true);
  assert.ok(all.classList.contains("busy"));
  assert.equal(all.textContent, "Saving 3 sources…");
  assert.deepEqual(env.rows().map((r) => [r.button.textContent, r.button.disabled]),
    [["Starting…", true], ["Starting…", true], ["Starting…", true]]);
  assert.deepEqual(env.ofType("downloadAll"), [{
    type: "downloadAll", tabId: 7, title: "Example tab", referer: "https://site.example/watch", jobId: "job-1",
    streamQuality: "1080", connections: "auto",
  }]);
  await flush();
  const streamRow = env.rows().find((r) => r.name.title === STREAM.url);
  assert.equal(streamRow.button.textContent, "10%");
  assert.equal(all.textContent, "Saving · 10%");

  reply.resolve({ results: [
    { url: VIDEO.url, ok: true, output: "/d/clip.mp4", size: 4096 },
    { url: STREAM.url, ok: true, skipped: true },
    { url: AUDIO.url, ok: false, error: "HTTP 404" },
    { url: "https://cdn.example/not-listed.mp4", ok: true },
  ] });
  await flush();
  const byUrl = Object.fromEntries(env.rows().map((r) => [r.name.title, r]));
  assert.equal(byUrl[VIDEO.url].button.textContent, "Saved ✓");
  assert.equal(byUrl[STREAM.url].button.textContent, "In master ✓");
  assert.equal(byUrl[AUDIO.url].button.textContent, "Failed — retry");
  assert.equal(byUrl[AUDIO.url].meta.textContent, "HTTP 404");
  assert.equal(all.textContent, "3/4 processed");
  assert.ok(!all.classList.contains("busy"));
  assert.equal(env.$("note").hidden, false);
  assert.equal(env.$("note").textContent, "1 source(s) failed. See the errors below each source.");
  const polls = env.ofType("streamProgress").filter((m) => m.jobId).length;
  await env.clock.advance(2000);
  assert.equal(env.ofType("streamProgress").filter((m) => m.jobId).length, polls, "job polling stopped");
});

test("Download all keeps following the job when one source finishes", async () => {
  const reply = deferred();
  const answers = [
    { jobId: "job-1", url: VIDEO.url, phase: "complete", output: "/d/clip.mp4" },
    { jobId: "job-1", url: AUDIO.url, phase: "saving", percent: 60 },
  ];
  const env = await loadPopup({
    items: [VIDEO, AUDIO],
    respond: { downloadAll: () => reply.promise, streamProgress: (m) => (m.jobId ? answers.shift() : undefined) },
  });
  env.click(env.$("downloadAll"));
  await flush();
  const [video, audio] = env.rows();
  assert.equal(video.button.textContent, "Saved ✓");
  assert.equal(env.$("downloadAll").textContent, "Saving 2 sources…", "a finished source does not relabel");
  await env.clock.advance(500);
  assert.equal(audio.button.textContent, "60%");
  assert.equal(env.$("downloadAll").textContent, "Saving · 60%");
  reply.resolve({ results: [{ url: VIDEO.url, ok: true }, { url: AUDIO.url, ok: true }] });
  await flush();
  assert.equal(env.$("downloadAll").textContent, "2/2 processed");
  assert.equal(env.$("note").hidden, true, "no failures, no note");
});

test("Download all without results marks every row failed and re-enables the button", async () => {
  for (const [answer, expected] of [
    [{ error: "The tab was closed." }, "The tab was closed."],
    [undefined, "Download failed. Please retry."],
    [() => { throw new Error("worker restarted"); }, "worker restarted"],
    [() => { throw "bare"; }, "bare"],
  ]) {
    const env = await loadPopup({ items: [VIDEO, STREAM], respond: { downloadAll: answer } });
    const all = env.$("downloadAll");
    env.click(all);
    await flush();
    assert.equal(all.disabled, false);
    assert.equal(all.textContent, "Download all");
    for (const row of env.rows()) {
      assert.equal(row.button.textContent, "Failed — retry");
      assert.equal(row.meta.textContent, expected);
    }
  }
});

// --- reopening the popup during a stream save ------------------------------------------------------

test("reopening the popup follows a running stream save and its overall label", async () => {
  const answers = [
    { url: STREAM.url, phase: "starting" },
    { url: STREAM.url, phase: "analyzing", preparing: true, preparingPercent: 12.5 },
    { url: STREAM.url, phase: "waiting" },
    { url: STREAM.url, phase: "saving" },
    { url: STREAM.url, phase: "saving", percent: 55.5 },
    { url: STREAM.url, phase: "paused" },
    { url: STREAM.url, phase: "finalizing" },
    { url: STREAM.url, phase: "complete", output: "/d/Night Train.mp4", size: 1024 ** 2 },
  ];
  const env = await loadPopup({ items: [STREAM], respond: { streamProgress: () => answers.shift() } });
  const all = env.$("downloadAll");
  const row = env.rows()[0];
  const labels = [all.textContent];
  for (let i = 0; i < 7; i++) {
    await env.clock.advance(500);
    labels.push(all.textContent);
  }
  assert.deepEqual(labels, ["Preparing…", "Fetching · 12%", "Queued…", "Downloading segments…", "Saving · 55%",
    "Saving · 55%", "Finalizing…", "Download all"]);
  assert.equal(row.button.textContent, "MP4 ready ✓");
  assert.equal(row.meta.textContent, "Saved 1.0 MB to Downloads");
  const polls = env.ofType("streamProgress").length;
  await env.clock.advance(5000);
  assert.equal(env.ofType("streamProgress").length, polls, "stops after the save finished");
  assert.deepEqual(env.ofType("streamProgress")[0], { type: "streamProgress", jobId: null, tabId: 7 });
});

test("an earlier finished save is not replayed onto the row", async () => {
  const answers = [
    { url: STREAM.url, phase: "complete", output: "/d/old.mp4" },
    new Error("no worker"),
    undefined,
  ];
  const env = await loadPopup({
    items: [STREAM],
    respond: { streamProgress: () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; } },
  });
  const row = env.rows()[0];
  assert.equal(row.button.textContent, "Save MP4");
  assert.equal(row.button.disabled, false);
  await env.clock.advance(1000);
  assert.equal(env.ofType("streamProgress").length, 3, "keeps polling for a new save");
  assert.equal(env.$("downloadAll").textContent, "Download all");
});

test("progress for a stream not listed here leaves the rows and overall label alone", async () => {
  const answers = [
    { url: "https://elsewhere.example/x.m3u8", phase: "saving", percent: 5 },
    { url: "https://elsewhere.example/x.m3u8", phase: "complete" },
  ];
  const env = await loadPopup({ items: [STREAM], respond: { streamProgress: () => answers.shift() } });
  assert.equal(env.$("downloadAll").textContent, "Download all");
  assert.equal(env.rows()[0].button.textContent, "Save MP4");
  await env.clock.advance(500);
  assert.equal(env.$("downloadAll").textContent, "Download all");
  const polls = env.ofType("streamProgress").length;
  await env.clock.advance(2000);
  assert.equal(env.ofType("streamProgress").length, polls);
});

// --- downloads from other pages --------------------------------------------------------------------

test("downloads from other pages are listed, updated and dropped when they end", async () => {
  const reply = deferred();
  let jobs = [
    { jobId: "j1", url: "https://old.example/hls/master.m3u8", title: "Old Movie",
      progress: { phase: "saving", percent: 20 } },
    { jobId: "j2", url: "https://old.example/x/clip.m3u8", progress: { phase: "waiting" } },
  ];
  const env = await loadPopup({
    items: [STREAM],
    respond: {
      jobs: () => ({ jobs }),
      download: () => reply.promise,
      forgetJob: () => { throw new Error("already gone"); },
    },
  });
  assert.equal(env.$("jobs").hidden, false);
  let rows = env.jobRows();
  assert.deepEqual(rows.map((r) => [r.name.textContent, r.button.hidden, r.button.textContent, r.meta.textContent]), [
    ["Old Movie", true, "20%", "Downloading and joining video segments…"],
    ["clip.m3u8", true, "Queued…", ""],
  ]);

  env.click(rows[0].cancel);
  assert.deepEqual(env.ofType("cancel"), [{ type: "cancel", jobId: "j1", tabId: 7 }]);

  // This page's own save is shown on its row, not again under Downloads.
  env.click(env.rows()[0].button);
  jobs = [
    { jobId: "job-1", url: STREAM.url, progress: { phase: "saving", percent: 1 } },
    { jobId: "j2", url: "https://old.example/x/clip.m3u8", progress: { phase: "failed", error: "HTTP 410" } },
  ];
  await env.clock.advance(1000);
  rows = env.jobRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name.textContent, "clip.m3u8");
  assert.equal(rows[0].meta.textContent, "HTTP 410");
  assert.equal(rows[0].remove.hidden, false);

  env.click(rows[0].remove);
  await flush();
  assert.deepEqual(env.ofType("forgetJob"), [{ type: "forgetJob", jobId: "j2" }]);
  assert.equal(env.jobRows().length, 0);
  assert.equal(env.rows().length, 1, "this page's list is untouched");

  jobs = [];
  await env.clock.advance(1000);
  assert.equal(env.$("jobs").hidden, true);
  reply.resolve({ ok: true });
  await flush();
});

test("a failed jobs poll is retried a second later", async () => {
  let fail = true;
  const env = await loadPopup({
    respond: { jobs: () => { if (fail) throw new Error("asleep"); return { jobs: [] }; } },
  });
  assert.equal(env.ofType("jobs").length, 1);
  assert.equal(env.$("jobs").hidden, true);
  fail = false;
  await env.clock.advance(1000);
  assert.equal(env.ofType("jobs").length, 2);
  await env.clock.advance(1000);
  assert.equal(env.ofType("jobs").length, 3);
});
