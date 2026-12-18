// offscreen.js with HLS: media and master playlists, fMP4 and MPEG-TS pieces, AES-128, alternate audio,
// refusals (live, DRM, too many pieces, not video), error messages, disk space, cancelling and clean-up.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeTransmuxer, blobBytes, concat, fragment, initSegment, loadEngine, topLevel, trakCount, tsPiece,
} from "../helpers/fake-offscreen-env.mjs";

const env = await loadEngine();
const CDN = "https://cdn.example.com/v";
const PAGE = "https://site.example.com/watch";
let counter = 0;
const job = (url, extra = {}) => ({ jobId: `hls-${++counter}`, url, referer: PAGE, title: "My video", quality: "best", ...extra });

beforeEach(() => env.reset());

// A media playlist: optional init map, optional key line, then one line per segment.
function mediaPlaylist(segments, { map = "init.mp4", key = "", endlist = true, durations = 2 } = {}) {
  return [
    "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0",
    ...(map ? [`#EXT-X-MAP:URI="${map}"`] : []),
    ...(key ? [key] : []),
    ...segments.flatMap((name) => [`#EXTINF:${durations}.0,`, name]),
    ...(endlist ? ["#EXT-X-ENDLIST"] : []),
  ].join("\n");
}

function serveFmp4Track(dir, count, { trackId = 1, handler = "vide" } = {}) {
  env.serve(`${dir}/init.mp4`, initSegment({ trackId, handler }));
  const names = [];
  for (let i = 0; i < count; i++) {
    env.serve(`${dir}/seg${i}.m4s`, fragment({ trackId, sequence: i + 1, time: i * 2000 }));
    names.push(`seg${i}.m4s`);
  }
  env.serve(`${dir}/index.m3u8`, mediaPlaylist(names));
  return `${dir}/index.m3u8`;
}

const errorOf = (result) => {
  assert.equal(result.final.event, "failed", `expected failure, got ${JSON.stringify(result.final)}`);
  return result.final.error;
};

test("media playlist of fMP4 pieces is saved as one MP4 and handed over as a blob URL", async () => {
  const url = serveFmp4Track(CDN, 3);
  const result = await env.run(job(url, { title: 'Bad: name/with*chars?', connections: "2" }));

  assert.deepEqual(result.ack.response, { ok: true });
  const done = result.final;
  assert.equal(done.event, "done");
  assert.equal(done.filename, "Bad_ name_with_chars_.mp4");
  assert.equal(done.mode, "parallel");
  assert.equal(done.qualityLabel, "");
  assert.equal(done.note, "");
  assert.deepEqual(done.variantUrls, []);
  assert.match(done.blobUrl, /^blob:/);

  const bytes = await blobBytes(env, done.blobUrl);
  assert.equal(done.size, bytes.length);
  const types = topLevel(bytes).map((item) => item.type);
  assert.deepEqual(types, ["ftyp", "moov", "moof", "mdat", "moof", "mdat", "moof", "mdat"]);
  assert.equal(trakCount(bytes), 1);

  // progress: analyzing, then saving from 0 up to 97, then finalizing at 98
  const phases = result.progress.map((p) => p.phase);
  assert.equal(phases[0], "analyzing");
  assert.equal(phases.at(-1), "finalizing");
  assert.ok(result.progress.every((p) => p.url === url));
  const first = result.progress.find((p) => p.phase === "saving");
  assert.equal(first.percent, 0);
  assert.equal(first.totalSegments, 4);
  assert.equal(first.durationSeconds, 6);
  assert.equal(first.transferMode, "parallel");
  const last = result.progress.filter((p) => p.phase === "saving").at(-1);
  assert.equal(last.percent, 97);
  assert.equal(last.segmentsDownloaded, 4);
  assert.equal(last.connections, 2);
  assert.ok(last.writtenBytes > 0);
  assert.ok(last.estimatedSize > 0);
  assert.equal(result.progress.at(-1).percent, 98);

  // headers rule requested for every host before fetching
  const headers = result.events.filter((m) => m.type === "engine-headers");
  assert.ok(headers.length >= 2);
  assert.ok(headers.every((m) => m.hosts.includes("cdn.example.com")));

  // staged tracks are removed, the output stays until released
  const dir = env.jobsDir().children.get(done.jobId);
  assert.deepEqual([...dir.children.keys()], ["output.mp4"]);
});

test("master playlist with alternate audio: TS video is transmuxed, fMP4 audio joined", async () => {
  env.serve(`${CDN}/master.m3u8`, [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
    "v720/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    "v1080/index.m3u8",
  ].join("\n"));
  // video: TS pieces. The first gives only the init, then init+data, then data only.
  env.serve(`${CDN}/v720/a.ts`, tsPiece({ mode: "init" }));
  env.serve(`${CDN}/v720/b.ts`, tsPiece({ mode: "full", time: 0 }));
  env.serve(`${CDN}/v720/c.ts`, tsPiece({ mode: "data", time: 2000 }));
  env.serve(`${CDN}/v720/index.m3u8`, mediaPlaylist(["a.ts", "b.ts", "c.ts"], { map: "" }));
  serveFmp4Track(`${CDN}/audio`, 2, { handler: "soun" });

  const result = await env.run(job(`${CDN}/master.m3u8`, { quality: "720" }));
  const done = result.final;
  assert.equal(done.event, "done", done.error);
  assert.equal(done.mode, "parallel · video + audio joined");
  assert.equal(done.qualityLabel, "720p · 0.8 Mbps");
  assert.deepEqual(done.variantUrls, [`${CDN}/v720/index.m3u8`, `${CDN}/v1080/index.m3u8`, `${CDN}/audio/index.m3u8`]);
  assert.equal(done.filename, "My video.mp4");

  assert.equal(FakeTransmuxer.instances.length, 1, "one transmuxer for the TS track");
  assert.deepEqual(FakeTransmuxer.instances[0].options, { keepOriginalTimestamps: true, remux: true });
  const bytes = await blobBytes(env, done.blobUrl);
  assert.equal(trakCount(bytes), 2);
  assert.equal(topLevel(bytes).filter((b) => b.type === "moof").length, 4); // 2 video + 2 audio
  assert.ok(!env.requests.some((r) => r.url.includes("v1080/a")), "the 1080p rendition is not fetched");

  // estimate from bandwidth × duration (800 kb/s × 6 s / 8)
  const saving = result.progress.find((p) => p.phase === "saving");
  assert.equal(saving.estimatedSize, 600000);
  assert.equal(saving.qualityLabel, "720p · 0.8 Mbps");
});

test("master playlist without separate audio and packed-audio pieces", async () => {
  env.serve(`${CDN}/m2.m3u8`, [
    "#EXTM3U", '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360', "low/index.m3u8",
  ].join("\n"));
  env.serve(`${CDN}/low/a.aac`, tsPiece({ kind: "adts", mode: "full" }));
  env.serve(`${CDN}/low/index.m3u8`, mediaPlaylist(["a.aac"], { map: "" }));
  const result = await env.run(job(`${CDN}/m2.m3u8`));
  assert.equal(result.final.event, "done", result.final.error);
  assert.equal(result.final.mode, "parallel");
  assert.equal(result.final.qualityLabel, "360p · 0.5 Mbps");
  assert.equal(trakCount(await blobBytes(env, result.final.blobUrl)), 1);
});

test("not enough disk space for the estimated size", async () => {
  env.serve(`${CDN}/big.m3u8`, ["#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=80000000", "big/index.m3u8"].join("\n"));
  serveFmp4Track(`${CDN}/big`, 2);
  env.quota = 10e6; // needs 80 Mb/s × 4 s / 8 = 40 MB × 2.2
  const result = await env.run(job(`${CDN}/big.m3u8`));
  assert.match(errorOf(result), /Not enough free disk space .*twice its size/);
  assert.equal(result.final.cancelled, false);
  assert.ok(!env.requests.some((r) => r.url.endsWith(".m4s")), "no piece is fetched");
  assert.ok(!env.jobsDir().children.has(result.final.jobId), "temp folder removed");
});

async function aesKeyAndEncrypt(keyBytes, iv, plain) {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, ["encrypt"]);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, plain));
}

test("AES-128 pieces are decrypted with one fetch of the key", async () => {
  const keyBytes = crypto.getRandomValues(new Uint8Array(16));
  const iv = new Uint8Array(16);
  iv[15] = 7;
  env.serve(`${CDN}/aes/init.mp4`, initSegment());
  env.serve(`${CDN}/aes/key.bin`, keyBytes);
  for (let i = 0; i < 2; i++) {
    env.serve(`${CDN}/aes/s${i}.m4s`, await aesKeyAndEncrypt(keyBytes, iv, fragment({ sequence: i + 1, time: i * 2000 })));
  }
  env.serve(`${CDN}/aes/index.m3u8`, mediaPlaylist(["s0.m4s", "s1.m4s"], {
    key: '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000007',
  }));
  const result = await env.run(job(`${CDN}/aes/index.m3u8`));
  assert.equal(result.final.event, "done", result.final.error);
  const bytes = await blobBytes(env, result.final.blobUrl);
  assert.equal(topLevel(bytes).filter((b) => b.type === "moof").length, 2);
  assert.equal(env.requests.filter((r) => r.url.endsWith("key.bin")).length, 1);
});

test("AES-128 with a key that is not 16 bytes fails with a clear message", async () => {
  env.serve(`${CDN}/badkey/init.mp4`, initSegment());
  env.serve(`${CDN}/badkey/key.bin`, new Uint8Array(15));
  env.serve(`${CDN}/badkey/s0.m4s`, new Uint8Array(32));
  env.serve(`${CDN}/badkey/index.m3u8`, mediaPlaylist(["s0.m4s"], { key: '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"' }));
  const result = await env.run(job(`${CDN}/badkey/index.m3u8`));
  assert.equal(errorOf(result), "The stream's decryption key is not valid.");
  assert.ok(env.opfs.aborted.includes("track0.mp4"), "the staged track is discarded");
  assert.ok(!env.jobsDir().children.has(result.final.jobId));
});

test("live, DRM and oversized playlists are refused", async () => {
  env.serve(`${CDN}/live.m3u8`, mediaPlaylist(["a.m4s"], { endlist: false }));
  assert.match(errorOf(await env.run(job(`${CDN}/live.m3u8`))), /live stream/);

  env.serve(`${CDN}/drm.m3u8`, mediaPlaylist(["a.m4s"], { key: '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"' }));
  assert.match(errorOf(await env.run(job(`${CDN}/drm.m3u8`))), /DRM-protected/);

  const many = Array.from({ length: 10001 }, (_, i) => `p${i}.ts`);
  env.serve(`${CDN}/many.m3u8`, mediaPlaylist(many, { map: "" }));
  assert.equal(errorOf(await env.run(job(`${CDN}/many.m3u8`))), "The playlist has too many pieces.");
});

test("a piece that is not video is rejected", async () => {
  env.serve(`${CDN}/html/index.m3u8`, mediaPlaylist(["a.ts"], { map: "" }));
  env.serve(`${CDN}/html/a.ts`, "<html>Access denied</html>");
  const result = await env.run(job(`${CDN}/html/index.m3u8`));
  assert.match(errorOf(result), /not video/);
  assert.ok(env.opfs.aborted.includes("track0.mp4"));
});

test("a transmuxer that never produces an init segment yields no video", async () => {
  env.serve(`${CDN}/empty/index.m3u8`, mediaPlaylist(["a.ts", "b.ts"], { map: "" }));
  env.serve(`${CDN}/empty/a.ts`, tsPiece({ mode: "data" }));
  env.serve(`${CDN}/empty/b.ts`, tsPiece({ mode: "none" }));
  assert.equal(errorOf(await env.run(job(`${CDN}/empty/index.m3u8`))), "No video data was received.");
});

test("addresses that are not playlists or not http(s) are refused", async () => {
  env.serve(`${CDN}/page.html`, "<html><body>hello</body></html>");
  assert.match(errorOf(await env.run(job(`${CDN}/page.html`))), /did not return an HLS or DASH playlist/);
  const result = await env.run(job("ftp://cdn.example.com/x.m3u8"));
  assert.equal(errorOf(result), "Only HTTP and HTTPS addresses can be saved.");
});

test("HTTP and network errors become user messages", async () => {
  const cases = [
    [403, /denied access \(HTTP 403\)/],
    [404, /expired \(HTTP 404\)/],
    [410, /expired \(HTTP 410\)/],
    [500, /^The video server answered HTTP 500\.$/],
  ];
  for (const [status, message] of cases) {
    env.serve(`${CDN}/s${status}.m3u8`, "", { status });
    assert.match(errorOf(await env.run(job(`${CDN}/s${status}.m3u8`))), message);
  }
  env.serve(`${CDN}/down.m3u8`, "", { networkError: true });
  assert.match(errorOf(await env.run(job(`${CDN}/down.m3u8`))), /Could not reach the video server/);

  // a piece that has gone (404 is not retried)
  env.serve(`${CDN}/gone/index.m3u8`, mediaPlaylist(["a.m4s"]));
  env.serve(`${CDN}/gone/init.mp4`, initSegment());
  assert.match(errorOf(await env.run(job(`${CDN}/gone/index.m3u8`))), /expired \(HTTP 404\)/);
});

test("a full disk while writing gives the disk-space message", async () => {
  const url = serveFmp4Track(`${CDN}/full`, 2);
  env.opfs.writeFault = () => new DOMException("quota", "QuotaExceededError");
  const result = await env.run(job(url));
  assert.equal(errorOf(result), "Not enough free disk space to save this video.");
  assert.ok(env.opfs.aborted.includes("track0.mp4"));
});

test("an unexpected non-Error failure is still reported", async () => {
  const url = serveFmp4Track(`${CDN}/odd`, 1);
  const id = `hls-${counter + 1}`;
  env.opfs.dirFault = (name) => (name === id ? "storage exploded" : undefined);
  const result = await env.run(job(url));
  assert.equal(result.final.jobId, id);
  assert.equal(errorOf(result), "storage exploded");
});

test("cancel while pieces are downloading stops the job and removes temp files", async () => {
  const url = serveFmp4Track(`${CDN}/slow`, 2);
  env.serve(`${CDN}/slow/seg1.m4s`, fragment({ sequence: 2, time: 2000 }), { delay: 10000 });
  const j = job(url);
  env.onSend = (message) => {
    if (message.event === "progress" && message.progress.phase === "saving" && message.progress.percent === 0) {
      setTimeout(() => env.dispatch({ target: "offscreen", type: "cancel", jobId: j.jobId }).then(({ response }) => {
        assert.deepEqual(response, { ok: true });
      }), 5);
    }
  };
  const started = Date.now();
  const result = await env.run(j);
  assert.ok(Date.now() - started < 5000, "the slow piece is abandoned");
  assert.equal(result.final.event, "failed");
  assert.equal(result.final.cancelled, true);
  assert.equal(result.final.error, "Cancelled.");
  assert.ok(env.opfs.aborted.includes("track0.mp4"));
  assert.ok(!env.jobsDir().children.has(j.jobId));
});

test("cancel as the last piece arrives stops before it is written", async () => {
  const url = serveFmp4Track(`${CDN}/late`, 1);
  const j = job(url);
  env.onSend = (message) => {
    const p = message.progress;
    if (p?.phase === "saving" && p.segmentsDownloaded === p.totalSegments && p.totalSegments) {
      env.dispatch({ target: "offscreen", type: "cancel", jobId: j.jobId });
    }
  };
  const result = await env.run(j);
  assert.equal(result.final.cancelled, true);
  assert.equal(result.final.error, "Cancelled.");
});

test("cancel while the tracks are being merged discards the output", async () => {
  const url = serveFmp4Track(`${CDN}/merge`, 2);
  const j = job(url);
  env.onSend = (message) => {
    if (message.progress?.phase === "finalizing") env.dispatch({ target: "offscreen", type: "cancel", jobId: j.jobId });
  };
  const result = await env.run(j);
  assert.equal(result.final.cancelled, true);
  assert.ok(env.opfs.aborted.includes("output.mp4"));
  assert.ok(!env.jobsDir().children.has(j.jobId));
});

test("a merge failure discards the output and reports the error", async () => {
  // the staged track is fine, but writing the merged output fails
  env.serve(`${CDN}/bad/index.m3u8`, mediaPlaylist(["a.m4s"]));
  env.serve(`${CDN}/bad/init.mp4`, initSegment());
  env.serve(`${CDN}/bad/a.m4s`, fragment());
  env.opfs.writeFault = (name) => (name === "output.mp4" ? new Error("write failed") : null);
  const result = await env.run(job(`${CDN}/bad/index.m3u8`));
  assert.equal(errorOf(result), "write failed");
  assert.ok(env.opfs.aborted.includes("output.mp4"));
});

test("messages the background cannot receive are ignored, and leftover track files do not block", async () => {
  const url = serveFmp4Track(`${CDN}/quiet`, 1);
  env.rejectSend = (message) => message.type !== "engine-headers"; // the save itself cannot start without that one
  env.opfs.removeFault = (name) => (name.startsWith("track") ? new Error("busy") : null);
  const result = await env.run(job(url));
  assert.equal(result.final.event, "done");
  const dir = env.jobsDir().children.get(result.final.jobId);
  assert.ok(dir.children.has("track0.mp4"), "removal failure is tolerated");
  assert.ok(dir.children.has("output.mp4"));
});

test("the save stops before any fetch when the local-network guard cannot be put in place", async () => {
  for (const reply of [() => ({ ok: false }), () => undefined]) {
    const url = serveFmp4Track(`${CDN}/unguarded`, 1);
    env.requests.length = 0;
    env.reply = (message) => (message.type === "engine-headers" ? reply() : { ok: true });
    const result = await env.run(job(url));
    env.reply = null;
    assert.equal(result.final.event, "failed");
    assert.match(result.final.error, /could not prepare this save/);
    assert.deepEqual(env.requests, [], "nothing was fetched");
  }
  env.rejectSend = (message) => message.type === "engine-headers";
  const result = await env.run(job(serveFmp4Track(`${CDN}/unreachable`, 1)));
  env.rejectSend = null;
  assert.equal(result.final.event, "failed");
});

test("a piece that concatenates init and data in one fetch is fine", async () => {
  env.serve(`${CDN}/one/a.mp4`, concat(initSegment(), fragment()));
  env.serve(`${CDN}/one/index.m3u8`, mediaPlaylist(["a.mp4"], { map: "" }));
  const result = await env.run(job(`${CDN}/one/index.m3u8`));
  assert.equal(result.final.event, "done");
  assert.deepEqual(topLevel(await blobBytes(env, result.final.blobUrl)).map((b) => b.type), ["ftyp", "moov", "moof", "mdat"]);
});
