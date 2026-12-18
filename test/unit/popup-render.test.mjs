// popup.js rendering: formatting helpers, progress phases, results and how sources are listed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPopup, plain } from "../helpers/fake-chrome-ui.mjs";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

test("formatSize picks a unit and keeps whole bytes", async () => {
  const { ctx } = await loadPopup();
  assert.equal(ctx.formatSize(0), "size unknown");
  assert.equal(ctx.formatSize(undefined), "size unknown");
  assert.equal(ctx.formatSize(500), "500 B");
  assert.equal(ctx.formatSize(1536), "1.5 KB");
  assert.equal(ctx.formatSize(300 * MB), "300.0 MB");
  assert.equal(ctx.formatSize(1.5 * GB), "1.5 GB");
  assert.equal(ctx.formatSize(5 * 1024 * GB), "5120.0 GB", "GB is the largest unit");
});

test("formatTime shows m:ss or h:mm:ss and nothing for unknown lengths", async () => {
  const { ctx } = await loadPopup();
  for (const bad of [0, -3, NaN, Infinity, undefined]) assert.equal(ctx.formatTime(bad), "");
  assert.equal(ctx.formatTime(5), "0:05");
  assert.equal(ctx.formatTime(65.4), "1:05");
  assert.equal(ctx.formatTime(3725), "1:02:05");
});

test("formatEta rounds up to seconds, minutes or hours", async () => {
  const { ctx } = await loadPopup();
  assert.equal(ctx.formatEta(0), "");
  assert.equal(ctx.formatEta(30.2), "~31 sec left");
  assert.equal(ctx.formatEta(125), "~3 min left");
  assert.equal(ctx.formatEta(7200), "~2.0 hr left");
});

test("fileName shows the decoded last path part, else the host, else the raw text", async () => {
  const { ctx } = await loadPopup();
  assert.equal(ctx.fileName("https://cdn.example/v/big%20movie.mp4?x=1"), "big movie.mp4");
  assert.equal(ctx.fileName("https://cdn.example/"), "cdn.example");
  assert.equal(ctx.fileName("not a url"), "not a url");
});

// --- progress phases --------------------------------------------------------------------------

async function streamRow(kind = "playlist") {
  const env = await loadPopup();
  const rowState = env.ctx.row({ url: "https://cdn.example/hls/master.m3u8", kind }, env.tab);
  env.$("list").append(rowState.element);
  return { env, rowState, view: env.rowView(rowState.element), show: (p) => env.ctx.showProgress(rowState, p) };
}

test("showProgress ignores a missing row or missing progress", async () => {
  const { env, rowState, view } = await streamRow();
  env.ctx.showProgress(undefined, { phase: "saving" });
  env.ctx.showProgress(rowState, undefined);
  assert.equal(view.button.textContent, "Save MP4");
  assert.equal(view.track.hidden, true);
});

test("starting/analyzing: Analyzing… with an indeterminate bar while the playlist is read", async () => {
  const { rowState, view, show } = await streamRow();
  rowState.jobId = "job-x";
  show({ phase: "starting" });
  assert.equal(rowState.jobId, "job-x", "keeps the known job id");
  assert.equal(view.button.textContent, "Analyzing…");
  assert.equal(view.meta.textContent, "Reading the playlist and choosing a video quality…");
  assert.ok(view.button.classList.contains("busy"));
  assert.ok(view.bar.classList.contains("indeterminate"));
  assert.equal(view.track.hidden, false);
  assert.equal(view.cancel.hidden, false);

  show({ phase: "analyzing", preparing: true, jobId: "job-y" });
  assert.equal(rowState.jobId, "job-y");
  assert.equal(view.button.textContent, "Preparing…");
});

test("preparing with a percent shows it on the button and the bar (clamped to 2–100%)", async () => {
  const { view, show } = await streamRow();
  show({ phase: "analyzing", preparing: true, preparingPercent: 42.7 });
  assert.equal(view.button.textContent, "42%");
  assert.equal(view.bar.style.width, "42.7%");
  assert.ok(!view.bar.classList.contains("indeterminate"));
  show({ phase: "starting", preparing: true, preparingPercent: 0.5 });
  assert.equal(view.button.textContent, "0%");
  assert.equal(view.bar.style.width, "2%");
  show({ phase: "starting", preparing: true, preparingPercent: 150 });
  assert.equal(view.bar.style.width, "100%");
});

test("fallbackSequential explains the switch to the one-stream reader", async () => {
  const { view, show } = await streamRow();
  show({ phase: "analyzing", fallbackSequential: true, segmentsDownloaded: 3 });
  assert.equal(view.meta.textContent,
    "The host rejected parallel requests; switching to its standard one-stream reader…");
});

test("piece fetching during analysis lists quality, pieces, connections, throttling, speed and bytes", async () => {
  const { view, show } = await streamRow();
  show({ phase: "analyzing", segmentsDownloaded: 3, totalSegments: 10, connections: 8, qualityLabel: "1080p",
    throttleReason: "HTTP 429", networkMbps: 12.34, writtenBytes: MB });
  assert.equal(view.meta.textContent,
    "1080p selected · fetching 3/10 pieces with 8 connections (lowered: HTTP 429) · 12.3 Mbps · 1.0 MB");
  show({ phase: "analyzing", segmentsDownloaded: 1, totalSegments: 4, connections: 16 });
  assert.equal(view.meta.textContent, "fetching 1/4 pieces with 16 connections");
});

test("waiting (queued) shows what is known about the job", async () => {
  const { view, show } = await streamRow();
  show({ phase: "waiting", qualityLabel: "720p", durationSeconds: 65, estimatedSize: 1.5 * GB,
    transferMode: "parallel", totalSegments: 10 });
  assert.equal(view.button.textContent, "Queued…");
  assert.equal(view.meta.textContent,
    "720p selected · video length 1:05 · about 1.5 GB · parallel · 0/10 pieces downloaded");
  assert.ok(view.bar.classList.contains("indeterminate"));
  show({ phase: "waiting", totalSegments: 10, segmentsDownloaded: 4 });
  assert.equal(view.meta.textContent, "4/10 pieces downloaded");
  show({ phase: "waiting" });
  assert.equal(view.meta.textContent, "");
});

test("finalizing fills the bar, hides Cancel and shows the bytes written", async () => {
  const { view, show } = await streamRow();
  show({ phase: "finalizing", writtenBytes: 5 * MB });
  assert.equal(view.button.textContent, "Finalizing…");
  assert.equal(view.meta.textContent, "5.0 MB written · finishing the MP4…");
  assert.equal(view.bar.style.width, "100%");
  assert.equal(view.cancel.hidden, true);
  show({ phase: "finalizing" });
  assert.equal(view.meta.textContent, "finishing the MP4…");
});

test("an unknown phase only marks the row busy", async () => {
  const { view, show } = await streamRow();
  show({ phase: "paused" });
  assert.equal(view.button.textContent, "Save MP4");
  assert.equal(view.meta.textContent.startsWith("HLS/DASH stream"), true);
  assert.equal(view.track.hidden, false);
});

test("saving without numbers shows Downloading… and a generic line", async () => {
  const { view, show } = await streamRow();
  show({ phase: "saving" });
  assert.equal(view.button.textContent, "Downloading…");
  assert.equal(view.bar.style.width, "2%");
  assert.equal(view.meta.textContent, "Downloading and joining video segments…");
});

test("saving while pieces still arrive lists every detail", async () => {
  const { view, show } = await streamRow();
  show({ phase: "saving", percent: 37.9, qualityLabel: "1080p", transferMode: "parallel", writtenBytes: 2048,
    processedSeconds: 65, durationSeconds: 3725, estimatedSize: 300 * MB, totalSegments: 100,
    segmentsDownloaded: 40, connections: 8, throttleReason: "slow host", networkMbps: 5, etaSeconds: 30 });
  assert.equal(view.button.textContent, "37%");
  assert.equal(view.bar.style.width, "37.9%");
  assert.equal(view.meta.textContent, "1080p · parallel · 2.0 KB written · 1:05 / 1:02:05 · " +
    "about 300.0 MB final · 40/100 pieces downloaded with 8 connections (lowered: slow host) · 5.0 Mbps · ~30 sec left");
  show({ phase: "saving", percent: 5, totalSegments: 10, segmentsDownloaded: 2, processedSeconds: 10 });
  assert.equal(view.meta.textContent, "2/10 pieces downloaded");
});

test("saving with the direct reader, encode speed or network speed", async () => {
  const { view, show } = await streamRow();
  show({ phase: "saving", percent: 50, reader: "direct", fallbackReason: "no range support", speed: 2.345,
    etaSeconds: 125 });
  assert.equal(view.meta.textContent,
    "one connection, no parallel fetch (no range support) · 2.3× speed · ~3 min left");
  show({ phase: "saving", percent: 50, reader: "direct", networkMbps: 3 });
  assert.equal(view.meta.textContent, "one connection, no parallel fetch · 3.0 Mbps");
  show({ phase: "saving", percent: 120, totalSegments: 10, segmentsDownloaded: 10, etaSeconds: 7200 });
  assert.equal(view.button.textContent, "120%");
  assert.equal(view.bar.style.width, "100%");
  assert.equal(view.meta.textContent, "all 10 pieces downloaded · ~2.0 hr left");
});

test("complete: MP4 ready for streams with the saved size, quality, mode and note", async () => {
  const { view, show } = await streamRow();
  show({ phase: "saving", percent: 90 });
  show({ phase: "complete", output: "/Downloads/Night Train.mp4", size: 1024, qualityLabel: "720p",
    transferMode: "direct", note: "audio kept" });
  assert.equal(view.button.textContent, "MP4 ready ✓");
  assert.equal(view.button.disabled, true);
  assert.equal(view.button.title, "/Downloads/Night Train.mp4");
  assert.equal(view.meta.textContent, "Saved 1.0 KB to Downloads · 720p · direct · audio kept");
  assert.equal(view.meta.title, "/Downloads/Night Train.mp4");
  assert.ok(!view.button.classList.contains("busy"));
  assert.equal(view.track.hidden, true);
  assert.equal(view.cancel.hidden, true);
  assert.equal(view.remove.hidden, true);
});

test("complete for a plain file reads Saved ✓", async () => {
  const { view, show } = await streamRow("video");
  show({ phase: "complete", output: "/d/a.mp4" });
  assert.equal(view.button.textContent, "Saved ✓");
  assert.equal(view.meta.textContent, "Saved file to Downloads");
});

test("failed shows the error in red and offers Remove", async () => {
  const { view, show } = await streamRow();
  show({ phase: "failed", error: "The stream is DRM-protected." });
  assert.equal(view.button.textContent, "Failed — retry");
  assert.equal(view.button.disabled, false);
  assert.equal(view.button.title, "The stream is DRM-protected.");
  assert.equal(view.meta.textContent, "The stream is DRM-protected.");
  assert.ok(view.meta.classList.contains("error"));
  assert.equal(view.remove.hidden, false);
});

test("cancelled reads Cancelled — retry without the error colour", async () => {
  const { view, show } = await streamRow();
  show({ phase: "cancelled" });
  assert.equal(view.button.textContent, "Cancelled — retry");
  assert.equal(view.meta.textContent, "Cancelled.");
  assert.ok(!view.meta.classList.contains("error"));
  assert.equal(view.cancel.hidden, true);
});

test("setResult: skipped renditions, Started ✓ and buttons outside a row", async () => {
  const { env, view } = await streamRow();
  env.ctx.setResult(view.button, { ok: true, skipped: true }, "playlist");
  assert.equal(view.button.textContent, "In master ✓");
  assert.equal(view.meta.textContent, "Included in the saved master playlist");
  assert.equal(view.meta.title, "");

  const before = view.meta.textContent;
  env.ctx.setResult(view.button, { ok: true }, "video");
  assert.equal(view.button.textContent, "Started ✓");
  assert.equal(view.button.title, "");
  assert.equal(view.meta.textContent, before, "nothing new to say until the file is saved");

  const loose = env.document.createElement("button");
  env.ctx.setResult(loose, undefined, "video");
  assert.equal(loose.textContent, "Failed — retry");
  assert.equal(loose.title, "Download failed.");
  env.ctx.setResult(loose, { ok: true, output: "/d/x" }, "video");
  assert.equal(loose.textContent, "Saved ✓");
});

// --- listing sources -------------------------------------------------------------------------

test("plain files are listed largest first with kind, type and size; segments are hidden", async () => {
  const env = await loadPopup({
    items: [
      { url: "https://cdn.example/a/small.mp3", kind: "audio", size: 0 },
      { url: "https://cdn.example/v/big%20movie.mp4", kind: "video", type: "video/mp4", size: 1.5 * MB },
      { url: "https://cdn.example/seg1.ts", kind: "segment", size: 9 * GB },
    ],
  });
  assert.equal(env.$("summary").textContent, "2 video or audio sources found on this page");
  const rows = env.rows();
  assert.deepEqual(rows.map((r) => [r.name.textContent, r.meta.textContent, r.button.textContent]), [
    ["big movie.mp4", "video · video/mp4 · 1.5 MB", "Download"],
    ["small.mp3", "audio · unknown type · size unknown", "Download"],
  ]);
  assert.equal(rows[0].name.title, "https://cdn.example/v/big%20movie.mp4");
  assert.deepEqual(rows.map((r) => [r.cancel.hidden, r.remove.hidden, r.track.hidden]),
    [[true, true, true], [true, true, true]]);
  assert.equal(env.$("downloadAll").hidden, false);
  assert.equal(env.$("note").hidden, true, "no hint when sources were found");
  assert.equal(env.ofType("streamProgress").length, 0, "no stream to follow");
});

test("a single stream is named by its cleaned title, with duration or observed bytes", async () => {
  const env = await loadPopup({
    tab: { id: 7, title: "", url: "https://site.example/watch" },
    items: [
      { url: "https://cdn.example/hls/master.m3u8", kind: "playlist", duration: 3720,
        title: "Watch Night Train (2026) Online Free on ExampleTV" },
    ],
  });
  const [row] = env.rows();
  assert.equal(env.$("summary").textContent, "1 video or audio source found on this page");
  assert.equal(row.name.textContent, "Night Train (2026)");
  assert.equal(row.button.textContent, "Save MP4");
  assert.equal(row.meta.textContent,
    "HLS/DASH stream · master.m3u8 · 1h 2m · final size will be estimated while saving");

  const untitled = await loadPopup({
    tab: { id: 7, title: "", url: "https://site.example/watch" },
    items: [{ url: "https://cdn.example/hls/index.m3u8", kind: "playlist", observedBytes: 2048 }],
  });
  assert.equal(untitled.rows()[0].name.textContent, "index.m3u8");
  assert.equal(untitled.rows()[0].meta.textContent,
    "HLS/DASH stream · index.m3u8 · 2.0 KB observed during playback; not the total size");

  const fromTab = await loadPopup({
    tab: { id: 7, title: "(3) Cat Video - YouTube", url: "https://site.example/watch" },
    items: [{ url: "https://cdn.example/hls/index.m3u8", kind: "playlist" }],
  });
  assert.equal(fromTab.rows()[0].name.textContent, "Cat Video");
});

test("several playlists: the master leads and the others say what they are", async () => {
  const base = "https://cdn.example/hls";
  const env = await loadPopup({
    tab: { id: 7, title: "Night Train", url: "https://site.example/watch" },
    items: [
      { url: "https://other.example/ad.m3u8", kind: "playlist", duration: 45, size: 10 },
      { url: `${base}/720.m3u8?tok=9`, kind: "playlist", duration: 600 },
      { url: `${base}/audio.m3u8`, kind: "playlist" },
      { url: "not a url", kind: "playlist" },
      { url: `${base}/late-master.m3u8`, kind: "playlist", role: "master", seenAt: 9 },
      { url: `${base}/master.m3u8?tok=1`, kind: "playlist", role: "master", seenAt: 5, duration: 600,
        renditions: [{ url: `${base}/720.m3u8?tok=2`, height: 720 }, { url: `${base}/audio.m3u8` },
          { url: "not a url" }] },
      { url: "https://other.example/clip.m3u8", kind: "playlist", duration: 3700 },
      { url: "https://other.example/extra.m3u8", kind: "playlist" },
      { url: "https://cdn.example/poster.mp4", kind: "video", size: 5 },
    ],
  });
  const rows = env.rows();
  assert.equal(env.$("summary").textContent, "9 video or audio sources found on this page");
  assert.equal(rows[0].name.textContent, "Night Train");
  assert.equal(rows[0].meta.textContent,
    "Main video · HLS/DASH stream · master.m3u8 · 10 min · final size will be estimated while saving");
  const names = Object.fromEntries(rows.slice(1).map((r) => [r.name.title, r.name.textContent]));
  assert.deepEqual(names, {
    "https://other.example/ad.m3u8": "Separate stream · 45 s",
    [`${base}/720.m3u8?tok=9`]: "720p version of the main video",
    [`${base}/audio.m3u8`]: "Audio or alternate track of the main video",
    "not a url": "Audio or alternate track of the main video",
    [`${base}/late-master.m3u8`]: "Separate stream",
    "https://other.example/clip.m3u8": "Separate stream · 1h 1m",
    "https://other.example/extra.m3u8": "Separate stream",
    "https://cdn.example/poster.mp4": "poster.mp4",
  });
  assert.ok(!rows[1].meta.textContent.startsWith("Main video"));
});

test("without a master, the longest playlist (then the oldest) is the main one", async () => {
  const { ctx } = await loadPopup();
  const a = { url: "https://x.example/a.m3u8", kind: "playlist", duration: 100, seenAt: 2 };
  const b = { url: "https://x.example/b.m3u8", kind: "playlist", duration: 100, seenAt: 1 };
  const c = { url: "https://x.example/c.m3u8", kind: "playlist" };
  const d = { url: "https://x.example/d.m3u8", kind: "playlist", seenAt: 3 };
  const { main, labels } = ctx.describeStreams([c, a, d, b, { url: "https://x.example/v.mp4", kind: "video" }]);
  assert.equal(main, b);
  assert.deepEqual(plain([...labels]), [
    ["https://x.example/c.m3u8", "Separate stream"],
    ["https://x.example/a.m3u8", "Separate stream · 1 min"],
    ["https://x.example/d.m3u8", "Separate stream"],
  ]);
  const reversed = ctx.describeStreams([b, d, a, c]);
  assert.equal(reversed.main, b);
  const none = ctx.describeStreams([]);
  assert.equal(none.main, undefined);
  assert.equal(none.labels.size, 0);
  const single = ctx.describeStreams([a]);
  assert.equal(single.main, a);
  assert.equal(single.labels.size, 0);
});
