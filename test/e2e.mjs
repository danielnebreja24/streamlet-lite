// node e2e.mjs — loads the extension in Playwright's Chromium, saves each fixture stream through the real
// background worker + offscreen engine, and checks every saved MP4 with ffprobe.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startServer } from "./server.mjs";

const extension = join(dirname(fileURLToPath(import.meta.url)), "..");
const profile = mkdtempSync(join(tmpdir(), "streamlet-lite-profile-"));
const downloads = mkdtempSync(join(tmpdir(), "streamlet-lite-downloads-"));
const { server, log, base } = await startServer();

const context = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: true,
  downloadsPath: downloads,
  // *.test names resolve to the local server but count as public sites (they are not local names).
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    "--host-resolver-rules=MAP *.test 127.0.0.1"],
});
const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
// A just-installed worker registers its listeners a moment after it appears; real users install first and
// play a video later, so give it that moment.
await worker.evaluate(() => true);
await new Promise((resolve) => setTimeout(resolve, 1000));

let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};
const probe = (path) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
  "format=duration:stream=codec_type,height,start_time", "-of", "json", path]).toString());
const decodes = (path) => execFileSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"],
  { stdio: ["ignore", "pipe", "pipe"] }).toString().trim() === "";

// Opens the test page, waits for the stream to be detected, then saves it the way the popup does.
async function save(name, src, { quality = "720", referer } = {}) {
  const page = await context.newPage();
  await page.goto(`${base}/page/${name}?src=${encodeURIComponent(src)}`);
  await page.waitForTimeout(1200);
  const reply = await worker.evaluate(async ({ src, quality, referer }) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url?.includes("/page/"));
    const items = Object.values(await readTab(tab.id));
    const item = items.find((i) => i.url.endsWith(src));
    if (!item) return { ok: false, error: `not detected (saw ${items.map((i) => i.url).join(", ")})` };
    try {
      return await downloadMedia({ ...item, kind: item.kind, title: tab.title, jobId: crypto.randomUUID(),
        tabId: tab.id, streamQuality: quality, connections: "auto", ...(referer ? { referer, headers: {} } : {}),
        detectedTitle: tab.title });
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }, { src, quality, referer });
  await page.close();
  return reply;
}

async function expectVideo(label, name, src, { height, quality } = {}) {
  const started = Date.now();
  const reply = await save(name, src, { quality });
  if (!reply?.ok) return check(label, false, reply?.error);
  const info = probe(reply.output);
  const types = info.streams.map((s) => s.codec_type).sort().join("+");
  const duration = Number(info.format.duration);
  const videoHeight = info.streams.find((s) => s.codec_type === "video")?.height;
  const problems = [];
  if (types !== "audio+video") problems.push(`streams ${types}`);
  if (Math.abs(duration - 20) > 1) problems.push(`duration ${duration}`);
  if (height && videoHeight !== height) problems.push(`height ${videoHeight}`);
  const starts = info.streams.map((s) => Number(s.start_time));
  if (Math.max(...starts) - Math.min(...starts) > 0.15 || Math.min(...starts) > 0.2) {
    problems.push(`audio/video start out of step: ${starts.join(", ")}`);
  }
  if (!decodes(reply.output)) problems.push("decode errors");
  check(label, !problems.length, problems.join(", ") ||
    `${types}, ${duration.toFixed(1)} s, ${videoHeight}p, "${reply.output.split("/").pop()}", ${Date.now() - started} ms`);
}

try {
  await expectVideo("HLS TS master, picks 720p", "hls-ts", "/hls-ts/master.m3u8", { height: 720, quality: "720" });
  await expectVideo("HLS TS master, picks 360p for 480 cap", "hls-ts-480", "/hls-ts/master.m3u8", { height: 360, quality: "480" });
  await expectVideo("HLS fMP4", "hls-fmp4", "/hls-fmp4/index.m3u8", { height: 360 });
  await expectVideo("HLS AES-128", "hls-aes", "/hls-aes/index.m3u8", { height: 360 });
  await expectVideo("HLS separate audio rendition", "hls-altaudio", "/hls-altaudio/master.m3u8", { height: 360 });
  await expectVideo("DASH separate video + audio", "dash", "/dash/manifest.mpd", { height: 360 });
  await expectVideo("Referer-protected stream (header rule)", "protected", "/protected/index.m3u8", { height: 360 });
  const segmentHits = log.filter((entry) => entry.path.startsWith("/protected/seg"));
  check("engine requests carried the page's Referer", segmentHits.length > 0 &&
    segmentHits.every((entry) => entry.referer.includes("/page/protected")), `${segmentHits.length} piece requests`);

  const bombStart = Date.now();
  const bomb = await save("dash-bomb", "/dash-bomb/manifest.mpd");
  check("hostile DASH manifest fails fast", !bomb?.ok && /too many pieces/i.test(bomb?.error || "") &&
    Date.now() - bombStart < 5000, `${bomb?.error} in ${Date.now() - bombStart} ms`);

  const blocked = await save("blocked", "/hls-fmp4/index.m3u8", { referer: "https://example.com/watch" });
  check("public page cannot make it fetch a local-network address", !blocked?.ok && /local network/i.test(blocked?.error || ""),
    blocked?.error);

  // A public stream server redirecting the engine to a local address: the request must never be sent.
  {
    const port = new URL(base).port;
    const regexes = await worker.evaluate(() => Promise.all(PRIVATE_URL_CONDITIONS.filter((c) => c.regexFilter)
      .map((c) => chrome.declarativeNetRequest.isRegexSupported({ regex: c.regexFilter }))));
    check("Chrome accepts the local-network regexes", regexes.length === 2 && regexes.every((r) => r.isSupported),
      JSON.stringify(regexes));
    const viaRedirect = (to) => `http://public.test:${port}/go/index.m3u8?to=${encodeURIComponent(to)}`;
    const saveFromPublicPage = (url) => worker.evaluate(({ url, port }) => downloadMedia({ url, kind: "playlist",
      title: "Redirect", referer: `http://public.test:${port}/page/redirect`, jobId: crypto.randomUUID(), tabId: -1 })
      .then((result) => result, (error) => ({ ok: false, error: String(error?.message || error) })), { url, port });

    const before = log.length;
    const redirected = await saveFromPublicPage(viaRedirect(`http://127.0.0.1:${port}/hls-fmp4/index.m3u8`));
    const reached = log.slice(before).filter((entry) => entry.host.startsWith("127.0.0.1"));
    check("a redirect to a local address is never requested", !redirected?.ok && reached.length === 0 &&
      log.slice(before).some((entry) => entry.path.startsWith("/go/")),
      `${redirected?.error}; local requests: ${JSON.stringify(reached.map((entry) => entry.path))}`);

    const publicHop = await saveFromPublicPage(viaRedirect(`http://cdn.test:${port}/hls-fmp4/index.m3u8`));
    check("a redirect to another public host still saves", publicHop?.ok && probe(publicHop.output).streams.length === 2,
      publicHop?.error || publicHop?.output);

    const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
    check("no session rules left after the saves", rules.length === 0, JSON.stringify(rules));
  }

  // Download all: the page loads the master and one of its renditions; only the master is saved.
  {
    const page = await context.newPage();
    await page.goto(`${base}/page/all?src=${encodeURIComponent("/hls-ts/master.m3u8")}`);
    await page.evaluate(() => fetch("/hls-ts/v1/index.m3u8").then((r) => r.text()));
    await page.waitForTimeout(1200);
    const reply = await worker.evaluate(async () => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes("/page/all"));
      return downloadAll(tab.id, tab.title, tab.url, crypto.randomUUID(), "best", { connections: "auto" });
    });
    const saved = reply.results.filter((r) => r.ok && !r.skipped);
    const skipped = reply.results.filter((r) => r.skipped);
    check("Download all saves the master and skips its rendition", saved.length === 1 && skipped.length === 1 &&
      probe(saved[0].output).streams.some((s) => s.height === 720), JSON.stringify(reply.results.map((r) =>
      ({ url: r.url.replace(base, ""), ok: r.ok, skipped: r.skipped, error: r.error }))));
    await page.close();
  }

  // Hover button: hovering a <video> shows "Save video"; clicking it saves the detected stream.
  {
    const page = await context.newPage();
    await page.goto(`${base}/page/hover?src=${encodeURIComponent("/hls-fmp4/index.m3u8")}`);
    await page.evaluate(() => {
      const video = document.createElement("video");
      video.style.cssText = "position:absolute;left:20px;top:20px;width:640px;height:360px;background:#000";
      document.body.append(video);
    });
    await page.waitForTimeout(1200);
    await page.mouse.move(300, 200);
    await page.waitForTimeout(200);
    await page.mouse.move(660 - 100 + 30, 20 + 8 + 12); // the button sits at the video's top-right corner
    await page.mouse.down();
    await page.mouse.up();
    const progress = await worker.evaluate(async () => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes("/page/hover"));
      for (let i = 0; i < 100; i++) {
        const current = await activeStreamProgress(tab.id);
        if (["complete", "failed", "cancelled"].includes(current?.phase)) return current;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return await activeStreamProgress(tab.id);
    });
    check("hover Save video button saves the stream", progress?.phase === "complete" &&
      probe(progress.output).streams.length === 2, progress?.error || progress?.phase || "no job started");
    await page.close();
  }

  // Cancel part-way through: the save stops and its temporary files are deleted.
  {
    const page = await context.newPage();
    await page.goto(`${base}/page/slow?src=${encodeURIComponent("/slow/hls-ts/v1/index.m3u8")}`);
    await page.waitForTimeout(1200);
    const outcome = await worker.evaluate(async () => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes("/page/slow"));
      const item = Object.values(await readTab(tab.id)).find((i) => i.url.includes("/slow/"));
      const jobId = crypto.randomUUID();
      const save = downloadMedia({ ...item, title: tab.title, jobId, tabId: tab.id, connections: "4" })
        .then(() => "finished", (error) => (error.cancelled ? "cancelled" : String(error.message)));
      await new Promise((resolve) => setTimeout(resolve, 700));
      const midway = (await chrome.storage.session.get(`stream-progress:${jobId}`))[`stream-progress:${jobId}`]?.phase;
      await cancelJob(jobId);
      const result = await save;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const status = await chrome.runtime.sendMessage({ target: "offscreen", type: "status" });
      return { midway, result, status };
    });
    check("cancel stops a save part-way and deletes its temporary files", outcome.midway === "saving" &&
      outcome.result === "cancelled" && !outcome.status.running.length && !outcome.status.stored.length,
      JSON.stringify(outcome));
    await page.close();
  }

  {
    const refused = await worker.evaluate(() => downloadMedia({ url: "file:///etc/hosts", kind: "playlist" })
      .then(() => "saved", (error) => String(error.message)));
    check("non-HTTP stream address is refused", /HTTP and HTTPS/.test(refused), refused);
  }

  // The popup opens without script errors.
  {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
    await page.waitForTimeout(800);
    const summary = await page.textContent("#summary");
    check("popup loads without errors", !errors.length && /found|No downloadable/.test(summary), errors.join(" | ") || summary);
    await page.close();
  }

  const leftovers = await worker.evaluate(async () => {
    const [offscreen] = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return offscreen ? chrome.runtime.sendMessage({ target: "offscreen", type: "status" }) : null;
  });
  check("no temporary files or running jobs left", leftovers && !leftovers.running.length && !leftovers.finished.length && !leftovers.stored.length,
    JSON.stringify(leftovers));
} finally {
  await context.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
  rmSync(downloads, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
