// background.js: runtime message validation and the popup's list/job/progress/file-download messages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../helpers/load-script.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setup, flush, senders, NO_RESPONSE, EXT_ID } from "../helpers/fake-chrome-background.mjs";

describe("sender validation", () => {
  test("ignores other extensions, malformed messages and messages addressed to the engine", async () => {
    const env = setup();
    assert.equal(await env.send({ type: "build" }, senders.foreign), NO_RESPONSE);
    assert.equal(await env.send(null), NO_RESPONSE);
    assert.equal(await env.send({ type: 5 }), NO_RESPONSE);
    assert.equal(await env.send({}), NO_RESPONSE);
    assert.equal(await env.send({ type: "build", target: "offscreen" }), NO_RESPONSE);
  });

  test("content scripts may only send 'found' and 'downloadBest'", async () => {
    const env = setup();
    env.session.put("tab:7", { u: { url: "u", kind: "video" } });
    for (const type of ["build", "list", "remove", "forgetJob", "jobs", "streamProgress", "download", "cancel",
      "downloadAll", "engine", "engine-headers"]) {
      assert.equal(await env.send({ type, tabId: 7, url: "u" }, senders.page(7)), NO_RESPONSE, type);
    }
    assert.ok(env.session.peek("tab:7").u, "remove from a page did nothing");
    assert.equal(env.env.calls.downloads.length, 0);
  });

  test("a sender that is neither an extension page nor a tab is ignored", async () => {
    const env = setup();
    assert.equal(await env.send({ type: "build" }, { id: EXT_ID }), NO_RESPONSE);
    assert.equal(await env.send({ type: "build" }, { id: EXT_ID, url: "https://site.example/" }), NO_RESPONSE);
  });

  test("a tab without a URL counts as a page", async () => {
    const env = setup();
    assert.equal(await env.send({ type: "build" }, { id: EXT_ID, tab: { id: 1 } }), NO_RESPONSE);
    assert.deepEqual(await env.send({ type: "found", items: [] }, { id: EXT_ID, tab: { id: 1 } }), { ok: true });
  });

  test("engine events are only accepted from the offscreen document", async () => {
    const env = setup();
    for (const sender of [senders.popup, senders.popupInTab,
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/offscreen.html`, tab: { id: 1 } }]) {
      assert.equal(await env.send({ type: "engine", jobId: "j", event: "progress" }, sender), NO_RESPONSE);
      assert.equal(await env.send({ type: "engine-headers", jobId: "j", hosts: [] }, sender), NO_RESPONSE);
    }
    assert.deepEqual(await env.send({ type: "engine", jobId: "j", event: "progress" }, senders.engine), { ok: true });
  });

  test("an unknown message type gets no answer", async () => {
    const env = setup();
    assert.equal(await env.send({ type: "nope" }), NO_RESPONSE);
  });

  test("'build' reports the worker's build number, also to the popup opened in a tab", async () => {
    const env = setup();
    const build = Number(/const STREAMLET_BUILD = (\d+);/.exec(readFileSync(join(ROOT, "title.js"), "utf8"))[1]);
    assert.deepEqual(await env.send({ type: "build" }), { build });
    assert.deepEqual(await env.send({ type: "build" }, senders.popupInTab), { build });
  });
});

describe("'list' and playlist probing", () => {
  const text = (body, { ok = true, log } = {}) => async (url, options) => {
    log?.push({ url, options });
    return { ok, text: async () => body };
  };

  test("returns the tab's items as stored when nothing needs probing", async () => {
    const fetchLog = [];
    const env = setup({ fetch: text("", { log: fetchLog }) });
    const items = {
      a: { url: "https://cdn.example/a.mp4", kind: "video" },
      b: { url: "https://cdn.example/b.m3u8", kind: "playlist", role: "media" },
      c: { url: "https://cdn.example/c.m3u8", kind: "playlist", probed: true },
    };
    env.session.put("tab:7", items);
    assert.deepEqual(await env.send({ type: "list", tabId: 7 }), { items: Object.values(items) });
    assert.deepEqual(await env.send({ type: "list", tabId: 8 }), { items: [] });
    assert.equal(fetchLog.length, 0);
  });

  async function probe(body, opts = {}) {
    const url = opts.url || "https://cdn.example/p/index.m3u8";
    const log = [];
    const env = setup({ fetch: opts.fetch || text(body, { ok: opts.ok, log }) });
    env.session.put("tab:7", { [url]: { url, kind: "playlist", referer: opts.referer || "https://site.example/" } });
    const { items } = await env.send({ type: "list", tabId: 7 });
    return { env, item: items[0], stored: env.session.peek("tab:7")[url], log };
  }

  test("a master playlist lists its renditions and audio tracks", async () => {
    const { item, stored, log, env } = await probe([
      "#EXTM3U",
      "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"audio/en.m3u8\"",
      "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"s\"",
      "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080",
      "",
      "# comment",
      "1080/index.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=2",
      "https://other.example/low.m3u8",
      "#EXT-X-MEDIA:TYPE=AUDIO,URI=\"http://[bad\"",
      "#EXT-X-STREAM-INF:BANDWIDTH=3",
    ].join("\r\n"));
    assert.deepEqual(item.renditions, [
      { url: "https://cdn.example/p/1080/index.m3u8", height: 1080 },
      { url: "https://other.example/low.m3u8", height: 0 },
      { url: "https://cdn.example/p/audio/en.m3u8", height: 0 },
      { url: "", height: 0 },
    ]);
    assert.equal(item.role, "master");
    assert.equal(item.probed, true);
    assert.equal(stored.role, "master");
    assert.equal(stored.probed, true);
    assert.equal(log[0].options.credentials, "omit");
    assert.equal(log[0].options.redirect, "manual");
    assert.ok(env.timers.includes(4000), "the probe has a 4 s timeout");
  });

  test("a media playlist reports its rounded duration", async () => {
    const { item } = await probe("#EXTM3U\n#EXTINF:4.5,\na.ts\n#EXTINF:4.4\nb.ts\n#EXTINF:x\n#EXT-X-ENDLIST");
    assert.equal(item.role, "media");
    assert.equal(item.duration, 9);
  });

  test("a DASH manifest counts as a master; other text is left unclassified", async () => {
    assert.deepEqual((await probe('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash">')).item.renditions, []);
    assert.equal((await probe("<MPD>")).item.role, "master");
    const { item, stored } = await probe("<html>not a playlist</html>");
    assert.equal(item.role, undefined);
    assert.equal(item.probed, true, "not probed again");
    assert.equal(stored.probed, true);
  });

  test("error responses, fetch failures and local-network addresses leave it unclassified", async () => {
    assert.equal((await probe("#EXTM3U\n#EXT-X-STREAM-INF:X\na.m3u8", { ok: false })).item.role, undefined);
    assert.equal((await probe("", { fetch: async () => {
      throw new TypeError("Failed to fetch");
    } })).item.role, undefined);
    const local = await probe("#EXTM3U\n#EXT-X-STREAM-INF:X\na.m3u8", { url: "http://127.0.0.1/a.m3u8" });
    assert.equal(local.log.length, 0);
    assert.equal(local.item.role, undefined);
    assert.equal(local.item.probed, true);
  });

  test("a playlist that does not answer is given up on after the timeout", async () => {
    const hang = (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    const { item } = await probe("", { fetch: hang });
    assert.equal(item.role, undefined);
    assert.equal(item.probed, true);
  });

  test("only the unclassified playlists are probed; the rest are returned unchanged", async () => {
    const log = [];
    const env = setup({ fetch: text("#EXTM3U\n#EXTINF:2,\na.ts", { log }) });
    const video = { url: "https://cdn.example/a.mp4", kind: "video" };
    const known = { url: "https://cdn.example/k.m3u8", kind: "playlist", role: "master" };
    env.session.put("tab:7", { video, known, p: { url: "https://cdn.example/p.m3u8", kind: "playlist" } });
    const { items } = await env.send({ type: "list", tabId: 7 });
    assert.deepEqual(items, [video, known, { url: "https://cdn.example/p.m3u8", kind: "playlist", role: "media",
      duration: 2, probed: true }]);
    assert.deepEqual(log.map((entry) => entry.url), ["https://cdn.example/p.m3u8"]);
  });

  test("an item removed while it was probed is not written back", async () => {
    const url = "https://cdn.example/gone.m3u8";
    let env;
    env = setup({ fetch: async () => {
      env.session.put("tab:7", {});
      return { ok: true, text: async () => "#EXTM3U\n#EXTINF:3,\na.ts" };
    } });
    env.session.put("tab:7", { [url]: { url, kind: "playlist" } });
    const { items } = await env.send({ type: "list", tabId: 7 });
    assert.equal(items[0].role, "media");
    assert.deepEqual(env.session.peek("tab:7"), {});
  });
});

describe("'remove' and 'forgetJob'", () => {
  test("removes a source, updates the badge and forgets its job", async () => {
    const env = setup();
    env.session.put("tab:7", { a: { url: "a" }, b: { url: "b" } });
    env.session.put("jobs", { j1: { jobId: "j1", url: "a" }, j2: { jobId: "j2", url: "b" } });
    env.session.put("stream-progress:j1", { phase: "failed" });
    assert.deepEqual(await env.send({ type: "remove", tabId: 7, url: "a", jobId: "j1" }), { ok: true });
    assert.deepEqual(env.session.peek("tab:7"), { b: { url: "b" } });
    assert.deepEqual(env.env.calls.badgeText.at(-1), { tabId: 7, text: "1" });
    assert.deepEqual(Object.keys(env.session.peek("jobs")), ["j2"]);
    assert.equal(env.session.peek("stream-progress:j1"), undefined);

    assert.deepEqual(await env.send({ type: "remove", tabId: 7, url: "b" }), { ok: true });
    assert.deepEqual(env.env.calls.badgeText.at(-1), { tabId: 7, text: "" });
    assert.deepEqual(Object.keys(env.session.peek("jobs")), ["j2"], "no job id: no job forgotten");
  });

  test("a badge error while removing is swallowed", async () => {
    const env = setup();
    env.chrome.action.setBadgeText = async () => {
      throw new Error("No tab");
    };
    assert.deepEqual(await env.send({ type: "remove", tabId: 7, url: "a" }), { ok: true });
    await flush();
  });

  test("'forgetJob' drops the job and its progress; no id is a no-op", async () => {
    const env = setup();
    env.session.put("stream-progress:j1", { phase: "complete" });
    env.session.put("stream-progress:j2", { phase: "complete" });
    env.session.put("jobs", { j1: { jobId: "j1" }, j2: { jobId: "j2" } });
    assert.deepEqual(await env.send({ type: "forgetJob", jobId: "j1" }), { ok: true });
    assert.deepEqual(env.session.peek("jobs"), { j2: { jobId: "j2" } });
    assert.equal(env.session.peek("stream-progress:j1"), undefined);
    assert.deepEqual(await env.send({ type: "forgetJob" }), { ok: true });
    assert.deepEqual(env.session.peek("jobs"), { j2: { jobId: "j2" } });
    // Forgetting when there is no job list yet.
    const fresh = setup();
    assert.deepEqual(await fresh.send({ type: "forgetJob", jobId: "x" }), { ok: true });
    assert.deepEqual(fresh.session.peek("jobs"), {});
  });
});

describe("'jobs' (the job list)", () => {
  const KEEP = 30 * 60 * 1000;

  test("lists jobs newest first with progress and the tab's active job", async () => {
    const env = setup({ now: 10 * KEEP });
    env.session.put("jobs", {
      a: { jobId: "a", title: "A", url: "ua", startedAt: 1 },
      b: { jobId: "b", title: "B", url: "ub", startedAt: 3 },
      c: { jobId: "c", title: "C", url: "uc", startedAt: 2 },
    });
    env.session.put("stream-progress:b", { phase: "downloading", updatedAt: 0 });
    env.session.put("stream-progress:c", { phase: "complete", updatedAt: 10 * KEEP - KEEP });
    env.session.put("active-stream-job:7", "b");
    const { jobs } = await env.send({ type: "jobs", tabId: 7 });
    assert.deepEqual(jobs, [
      { jobId: "b", title: "B", url: "ub", startedAt: 3, progress: { phase: "downloading", updatedAt: 0 }, activeForTab: true },
      { jobId: "c", title: "C", url: "uc", startedAt: 2, progress: { phase: "complete", updatedAt: 10 * KEEP - KEEP }, activeForTab: false },
      { jobId: "a", title: "A", url: "ua", startedAt: 1, progress: null, activeForTab: false },
    ]);
    assert.equal(Object.keys(env.session.peek("jobs")).length, 3, "nothing pruned");
  });

  test("finished jobs older than 30 minutes are dropped from the list and from storage", async () => {
    const env = setup({ now: 100 * KEEP });
    env.session.put("jobs", {
      done: { jobId: "done", url: "u1", startedAt: 1 },
      failed: { jobId: "failed", url: "u2", startedAt: 2 },
      cancelled: { jobId: "cancelled", url: "u3", startedAt: 3 },
      running: { jobId: "running", url: "u4", startedAt: 4 },
      fresh: { jobId: "fresh", url: "u5", startedAt: 5 },
    });
    const old = 100 * KEEP - KEEP - 1;
    env.session.put("stream-progress:done", { phase: "complete", updatedAt: old });
    env.session.put("stream-progress:failed", { phase: "failed", updatedAt: old });
    env.session.put("stream-progress:cancelled", { phase: "cancelled", updatedAt: old });
    env.session.put("stream-progress:running", { phase: "downloading", updatedAt: old });
    env.session.put("stream-progress:fresh", { phase: "failed", updatedAt: 100 * KEEP - KEEP });
    const { jobs } = await env.send({ type: "jobs", tabId: 1 });
    assert.deepEqual(jobs.map((job) => job.jobId), ["fresh", "running"]);
    assert.deepEqual(env.session.peek("jobs"), {
      running: { jobId: "running", url: "u4", startedAt: 4 },
      fresh: { jobId: "fresh", url: "u5", startedAt: 5 },
    }, "stored without the progress/activeForTab view fields");
  });

  test("an empty or unreadable job list answers with no jobs", async () => {
    const env = setup();
    assert.deepEqual(await env.send({ type: "jobs", tabId: 1 }), { jobs: [] });
    env.chrome.storage.session.get = async () => {
      throw new Error("storage gone");
    };
    assert.deepEqual(await env.send({ type: "jobs", tabId: 1 }), { jobs: [] });
  });
});

describe("'streamProgress'", () => {
  test("follows a batch to its current stream, else the job itself, else the tab's active job", async () => {
    const env = setup();
    env.session.put("batch:b1", "s1");
    env.session.put("stream-progress:s1", { phase: "downloading", jobId: "s1" });
    env.session.put("stream-progress:j1", { phase: "complete", jobId: "j1" });
    env.session.put("active-stream-job:7", "j1");
    assert.deepEqual(await env.send({ type: "streamProgress", jobId: "b1" }), { phase: "downloading", jobId: "s1" });
    assert.deepEqual(await env.send({ type: "streamProgress", jobId: "j1" }), { phase: "complete", jobId: "j1" });
    assert.deepEqual(await env.send({ type: "streamProgress", tabId: 7 }), { phase: "complete", jobId: "j1" });
    assert.equal(await env.send({ type: "streamProgress", tabId: 8 }), null);
    assert.equal(await env.send({ type: "streamProgress", jobId: "unknown" }), null);
  });
});

describe("'download' of an ordinary file", () => {
  async function download(msg, env = setup()) {
    const reply = await env.send({ type: "download", ...msg });
    return { reply, options: env.env.calls.downloads.at(-1), env };
  }

  test("hands the file to Chrome's download manager, named after the cleaned title", async () => {
    const { reply, options } = await download({ url: "https://cdn.example/v/clip.mp4?x=1", kind: "video",
      title: "Watch Night Train (2026) Online Free on ExampleTV" });
    assert.deepEqual(options, { url: "https://cdn.example/v/clip.mp4?x=1", filename: "Night Train (2026).mp4",
      saveAs: false, conflictAction: "uniquify" });
    assert.equal(reply.ok, true);
    assert.equal(reply.note, "");
    assert.equal(reply.output, undefined);
  });

  const names = [
    ["no title: the URL's file name, decoded, without its extension",
      { url: "https://cdn.example/My%20Clip.WEBM" }, "My Clip.webm"],
    ["unsafe characters are replaced and dots trimmed",
      { url: "https://cdn.example/a.mp4", title: '..a/b\\c:d*e?f"g<h>i|j\u0001k   l..' }, "a_b_c_d_e_f_g_h_i_j_k l.mp4"],
    ["a title's own extension is dropped", { url: "https://cdn.example/a.mkv", title: "Show.exe" }, "Show.mkv"],
    ["the extension comes from the type when the URL has none",
      { url: "https://cdn.example/stream", mediaType: "video/quicktime" }, "stream.mov"],
    ["a non-media URL extension is ignored", { url: "https://cdn.example/get.php", mediaType: "audio/x-wav" }, "get.wav"],
    ["unknown audio types become m4a", { url: "https://cdn.example/a", mediaType: "audio/x-unknown" }, "a.m4a"],
    ["unknown video types become mp4", { url: "https://cdn.example/a", mediaType: "application/octet-stream" }, "a.mp4"],
    ["no type at all becomes mp4", { url: "https://cdn.example/a" }, "a.mp4"],
    ["an empty path is named 'video'", { url: "https://cdn.example/" }, "video.mp4"],
    ["a title that is only unsafe characters falls back to 'video'", { url: "https://cdn.example/x.mp3", title: "..." }, "video.mp3"],
    ["very long titles are cut to 120 characters", { url: "https://cdn.example/x.mp4", title: "a".repeat(300) }, `${"a".repeat(120)}.mp4`],
  ];
  for (const [name, msg, filename] of names) {
    test(name, async () => {
      const { reply, options } = await download({ kind: "video", ...msg });
      assert.equal(reply.ok, true);
      assert.equal(options.filename, filename);
    });
  }

  test("safeName treats a missing name as empty", () => {
    const env = setup();
    assert.equal(env.ctx.safeName(undefined), "");
    assert.equal(env.ctx.safeName(null), "");
  });

  test("refuses anything but http(s)", async () => {
    const { reply, env } = await download({ url: "file:///etc/passwd", kind: "video" });
    assert.deepEqual(reply, { ok: false, cancelled: false, error: "Only HTTP and HTTPS files can be saved." });
    assert.equal(env.env.calls.downloads.length, 0);
  });

  test("reports download-manager errors, also ones that are not Error objects", async () => {
    let env = setup();
    env.env.downloadError = new Error("Invalid filename");
    assert.deepEqual((await download({ url: "https://cdn.example/a.mp4" }, env)).reply,
      { ok: false, cancelled: false, error: "Invalid filename" });
    env = setup();
    env.env.downloadError = "plain string";
    assert.deepEqual((await download({ url: "https://cdn.example/a.mp4" }, env)).reply,
      { ok: false, cancelled: false, error: "plain string" });
  });
});

describe("'downloadBest' from the page's hover button", () => {
  const page = senders.page(7, "https://site.example/watch");

  test("picks the master playlist over media playlists and files", async () => {
    const env = setup();
    env.session.put("tab:7", {
      v: { url: "https://cdn.example/big.mp4", kind: "video", size: 9e9 },
      m: { url: "https://cdn.example/720/index.m3u8", kind: "playlist", seenAt: 50 },
      s: { url: "https://cdn.example/seg.m4s", kind: "segment", seenAt: 99 },
      master: { url: "https://cdn.example/hls/master.m3u8", kind: "playlist", seenAt: 1, title: "Own title",
        referer: "https://player.example/" },
    });
    const reply = await env.send({ type: "downloadBest", title: "Page" }, page);
    assert.deepEqual(reply, { ok: true, jobId: "uuid-1", kind: "playlist" });
    await flush();
    const start = env.env.calls.offscreen.find((m) => m.type === "start");
    assert.equal(start.job.url, "https://cdn.example/hls/master.m3u8");
    assert.equal(start.job.title, "Own title");
    assert.equal(start.job.referer, "https://player.example/");
    assert.equal(env.session.peek("active-stream-job:7"), "uuid-1");
  });

  test("among files, the newest or largest wins; the page title and URL fill the gaps", async () => {
    const env = setup();
    env.session.put("tab:7", {
      a: { url: "https://cdn.example/small.mp4", kind: "video", size: 10 },
      b: { url: "https://cdn.example/large.mp4", kind: "video", size: 20 },
      c: { url: "https://cdn.example/none.mp4", kind: "video" },
      d: { url: "https://cdn.example/none2.mp4", kind: "video" },
    });
    assert.deepEqual(await env.send({ type: "downloadBest", title: "Night Train - Watch Online" }, page),
      { ok: true, jobId: "uuid-1", kind: "video" });
    await flush();
    assert.equal(env.env.calls.downloads[0].url, "https://cdn.example/large.mp4");
    assert.equal(env.env.calls.downloads[0].filename, "Night Train.mp4");
  });

  test("playlists beat files when there is no master", async () => {
    const env = setup();
    env.session.put("tab:7", {
      a: { url: "https://cdn.example/a.mp4", kind: "video", size: 1e9 },
      p: { url: "https://cdn.example/a.m3u8", kind: "playlist", seenAt: 1 },
      a2: { url: "https://cdn.example/b.mp4", kind: "video", size: 1e10 },
    });
    assert.equal((await env.send({ type: "downloadBest" }, page)).kind, "playlist");
  });

  test("falls back to the video element's http(s) URL, else asks the user to play the video", async () => {
    const env = setup();
    assert.deepEqual(await env.send({ type: "downloadBest", fallbackUrl: "https://cdn.example/el.mp4" }, page),
      { ok: true, jobId: "uuid-1", kind: "video" });
    await flush();
    assert.equal(env.env.calls.downloads[0].url, "https://cdn.example/el.mp4");
    assert.equal(env.env.calls.downloads[0].filename, "el.mp4");
    const play = { ok: false, error: "Play the video first so Streamlet Lite can detect its stream." };
    assert.deepEqual(await env.send({ type: "downloadBest", fallbackUrl: "blob:https://site.example/1" }, page), play);
    assert.deepEqual(await env.send({ type: "downloadBest", fallbackUrl: 42 }, page), play);
    assert.deepEqual(await env.send({ type: "downloadBest" }, page), play);
  });

  test("does not start a second save while one is running for the tab", async () => {
    const env = setup();
    env.session.put("active-stream-job:7", "j1");
    env.session.put("stream-progress:j1", { phase: "downloading", jobId: "j1" });
    env.session.put("tab:7", { a: { url: "https://cdn.example/a.mp4", kind: "video" } });
    assert.deepEqual(await env.send({ type: "downloadBest" }, page), { ok: true, jobId: "j1", alreadyRunning: true });
    assert.equal(env.env.calls.downloads.length, 0);
    for (const phase of ["complete", "failed", "cancelled"]) {
      env.session.put("stream-progress:j1", { phase, jobId: "j1" });
      assert.equal((await env.send({ type: "downloadBest" }, page)).alreadyRunning, undefined, phase);
    }
    // An active-job pointer whose progress is gone counts as idle.
    env.session.remove("stream-progress:j1");
    assert.equal((await env.send({ type: "downloadBest" }, page)).ok, true);
  });

  test("a failing save is not reported back (the page already has its answer)", async () => {
    const env = setup();
    env.session.put("tab:7", { a: { url: "ftp://cdn.example/a.mp4", kind: "video" } });
    assert.deepEqual(await env.send({ type: "downloadBest" }, page), { ok: true, jobId: "uuid-1", kind: "video" });
    await flush();
    assert.equal(env.env.calls.downloads.length, 0);
  });

  test("is ignored from extension pages", async () => {
    const env = setup();
    assert.equal(await env.send({ type: "downloadBest", fallbackUrl: "https://cdn.example/a.mp4" }), NO_RESPONSE);
  });
});
