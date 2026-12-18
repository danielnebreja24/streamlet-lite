// offscreen.js with DASH: segment templates and lists, representations stored as one file (fetched in
// 8 MB byte ranges, with fall-backs when the server does not support ranges), size and disk limits,
// live/DRM refusals and cancelling while planning.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { blobBytes, concat, fragment, initSegment, loadEngine, topLevel, trakCount } from "../helpers/fake-offscreen-env.mjs";

const env = await loadEngine();
const CDN = "https://cdn.example.com/d";
const MEDIA = "https://media.example.com";
const PAGE = "https://site.example.com/watch";
const MB = 1024 * 1024;
let counter = 0;
const job = (url, extra = {}) => ({ jobId: `dash-${++counter}`, url, referer: PAGE, title: "Clip", quality: "best", ...extra });

beforeEach(() => env.reset());

const mpd = (body, attrs = 'type="static" mediaPresentationDuration="PT4S"') =>
  `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}>${body}</MPD>`;

const mdatOf = (bytes) => {
  const mdat = topLevel(bytes).find((b) => b.type === "mdat");
  return bytes.subarray(mdat.start, mdat.start + mdat.size);
};

const errorOf = (result) => {
  assert.equal(result.final.event, "failed", `expected failure, got ${JSON.stringify(result.final)}`);
  return result.final.error;
};

// A representation stored as one file at url.
const wholeFileMpd = (url, bandwidth = 1000000) => mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4">
  <Representation id="v" bandwidth="${bandwidth}" width="1280" height="720"><BaseURL>${url}</BaseURL></Representation>
</AdaptationSet></Period>`);

test("segment template with timeline, video and audio, multi-period note", async () => {
  env.serve(`${CDN}/v-init.mp4`, initSegment());
  env.serve(`${CDN}/a-init.mp4`, initSegment({ handler: "soun" }));
  for (let i = 1; i <= 2; i++) {
    env.serve(`${CDN}/v-${i}.m4s`, fragment({ sequence: i, time: (i - 1) * 2000 }));
    env.serve(`${CDN}/a-${i}.m4s`, fragment({ sequence: i, time: (i - 1) * 2000 }));
  }
  const template = (id) => `<SegmentTemplate timescale="1000" initialization="${id}-init.mp4" media="${id}-$Number$.m4s" startNumber="1">
    <SegmentTimeline><S t="0" d="2000" r="1"/></SegmentTimeline></SegmentTemplate>`;
  env.serve(`${CDN}/manifest.mpd`, mpd(`<Period duration="PT4S">
    <AdaptationSet contentType="video"><Representation id="v" bandwidth="1500000" height="720">${template("v")}</Representation></AdaptationSet>
    <AdaptationSet contentType="audio"><Role value="main"/><Representation id="a" bandwidth="128000">${template("a")}</Representation></AdaptationSet>
  </Period><Period duration="PT4S"/>`));

  const result = await env.run(job(`${CDN}/manifest.mpd`));
  const done = result.final;
  assert.equal(done.event, "done", done.error);
  assert.equal(done.mode, "parallel · video + audio joined");
  assert.equal(done.note, "only the first part of this multi-part stream was saved");
  assert.equal(done.qualityLabel, "720p · 1.6 Mbps");
  assert.deepEqual(done.variantUrls, []);
  const bytes = await blobBytes(env, done.blobUrl);
  assert.equal(trakCount(bytes), 2);
  assert.equal(topLevel(bytes).filter((b) => b.type === "moof").length, 4);
  // estimate from the combined bandwidth over 4 s
  assert.equal(result.progress.find((p) => p.phase === "saving").estimatedSize, Math.round(1628000 * 4 / 8));
});

test("segment list without an init piece", async () => {
  env.serve(`${CDN}/list-1.mp4`, concat(initSegment(), fragment()));
  env.serve(`${CDN}/list-2.mp4`, fragment({ sequence: 2, time: 2000 }));
  env.serve(`${CDN}/list.mpd`, mpd(`<Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1">
    <SegmentList><SegmentURL media="list-1.mp4"/><SegmentURL media="list-2.mp4"/></SegmentList>
  </Representation></AdaptationSet></Period>`));
  const result = await env.run(job(`${CDN}/list.mpd`));
  assert.equal(result.final.event, "done", result.final.error);
  const pieces = env.requests.filter((r) => r.url.includes("list-")).map((r) => r.url).sort();
  assert.deepEqual(pieces, [`${CDN}/list-1.mp4`, `${CDN}/list-2.mp4`]);
});

test("a representation stored as one file is fetched in 8 MB byte ranges", async () => {
  const file = concat(initSegment(), fragment({ payload: 9 * MB }));
  env.serve(`${MEDIA}/whole.mp4`, file);
  env.serve(`${CDN}/whole.mpd`, wholeFileMpd(`${MEDIA}/whole.mp4`));
  const result = await env.run(job(`${CDN}/whole.mpd`));
  const done = result.final;
  assert.equal(done.event, "done", done.error);
  const ranges = env.requests.filter((r) => r.url === `${MEDIA}/whole.mp4`).map((r) => r.range);
  assert.deepEqual(ranges[0], [0, 0], "size probe");
  assert.deepEqual(ranges.slice(1).sort((a, b) => a[0] - b[0]), [[0, 8 * MB - 1], [8 * MB, file.length - 1]]);
  const out = await blobBytes(env, done.blobUrl);
  assert.equal(done.size, out.length);
  assert.deepEqual(mdatOf(out), mdatOf(file), "sample data is copied unchanged");
  assert.ok(result.events.some((m) => m.type === "engine-headers" && m.hosts.includes("media.example.com")));
  const saving = result.progress.filter((p) => p.phase === "saving");
  assert.equal(saving[0].estimatedSize, file.length, "the known file size is the estimate");
  assert.equal(saving[0].totalSegments, 2);
});

test("whole file falls back to one request when ranges are not usable", async (t) => {
  const file = concat(initSegment(), fragment());
  const scenarios = {
    "range ignored (200)": () => env.serve(`${MEDIA}/f.mp4`, file, { ranges: false }),
    "no Content-Range total": () => env.routes.set(`${MEDIA}/f.mp4`, (request) => new Response(
      request.range ? file.subarray(0, 1) : file, { status: request.range ? 206 : 200 })),
    "range refused (HTTP 416)": () => env.routes.set(`${MEDIA}/f.mp4`, (request) => new Response(
      request.range ? "" : file, { status: request.range ? 416 : 200 })),
    "range request fails to connect": () => env.routes.set(`${MEDIA}/f.mp4`, (request) => {
      if (request.range) throw new TypeError("Failed to fetch");
      return new Response(file);
    }),
  };
  for (const [name, setup] of Object.entries(scenarios)) {
    await t.test(name, async () => {
      env.reset();
      setup();
      env.serve(`${CDN}/f.mpd`, wholeFileMpd(`${MEDIA}/f.mp4`));
      const result = await env.run(job(`${CDN}/f.mpd`));
      assert.equal(result.final.event, "done", result.final.error);
      const plain = env.requests.filter((r) => r.url === `${MEDIA}/f.mp4` && !r.range);
      assert.equal(plain.length, 1, "one whole-file request");
      assert.deepEqual(mdatOf(await blobBytes(env, result.final.blobUrl)), mdatOf(file));
    });
  }
});

test("whole file of implausible size or larger than free space is refused", async () => {
  env.serve(`${MEDIA}/huge.mp4`, new Uint8Array(16), { reportedSize: 65 * 1024 ** 3 });
  env.serve(`${CDN}/huge.mpd`, wholeFileMpd(`${MEDIA}/huge.mp4`));
  assert.equal(errorOf(await env.run(job(`${CDN}/huge.mpd`))), "The server reports an implausibly large file, so it was not saved.");

  env.serve(`${MEDIA}/big.mp4`, new Uint8Array(16), { reportedSize: 10 * 1024 ** 3 });
  env.serve(`${CDN}/big.mpd`, wholeFileMpd(`${MEDIA}/big.mp4`));
  env.quota = 20 * 1024 ** 3;
  env.usage = 1024 ** 3;
  const result = await env.run(job(`${CDN}/big.mpd`));
  assert.match(errorOf(result), /Not enough free disk space .*twice its size/);
  assert.equal(env.requests.filter((r) => r.url === `${MEDIA}/big.mp4`).length, 1, "only the size probe");
  assert.ok(!env.jobsDir().children.has(result.final.jobId));
});

test("cancel while the file size is being probed", async () => {
  env.serve(`${MEDIA}/probe.mp4`, new Uint8Array(16));
  env.serve(`${CDN}/probe.mpd`, wholeFileMpd(`${MEDIA}/probe.mp4`));
  const j = job(`${CDN}/probe.mpd`);
  env.onSend = (message) => {
    if (message.type === "engine-headers" && message.hosts.includes("media.example.com")) {
      env.dispatch({ target: "offscreen", type: "cancel", jobId: j.jobId });
    }
  };
  const result = await env.run(j);
  assert.equal(result.final.cancelled, true);
  assert.equal(result.final.error, "Cancelled.");
});

test("an empty timeline yields no pieces and no video", async () => {
  const realNow = performance.now;
  performance.now = () => 1000; // no time passes: speed and ETA must not divide by zero
  try {
    env.serve(`${CDN}/empty.mpd`, mpd(`<Period><AdaptationSet contentType="video"><Representation id="v">
      <SegmentTemplate media="v-$Number$.m4s"><SegmentTimeline/></SegmentTemplate></Representation></AdaptationSet></Period>`));
    const result = await env.run(job(`${CDN}/empty.mpd`));
    assert.equal(errorOf(result), "No video data was received.");
    const saving = result.progress.filter((p) => p.phase === "saving");
    const report = saving.at(-1);
    assert.equal(report.totalSegments, 0);
    assert.equal(report.percent, 0);
    assert.equal(report.networkMbps, 0);
    assert.equal(report.estimatedSize, 0);
    assert.equal(report.etaSeconds, 0);
  } finally {
    performance.now = realNow;
  }
});

test("live and DRM-protected DASH are refused", async () => {
  env.serve(`${CDN}/live.mpd`, mpd("<Period/>", 'type="dynamic"'));
  assert.match(errorOf(await env.run(job(`${CDN}/live.mpd`))), /live stream/);

  env.serve(`${CDN}/drm.mpd`, mpd(`<Period><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:uuid:x"/>
    <Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>`));
  assert.match(errorOf(await env.run(job(`${CDN}/drm.mpd`))), /DRM-protected/);
});
