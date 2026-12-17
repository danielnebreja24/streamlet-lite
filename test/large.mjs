// node large.mjs [minutes] — saves a long, high-bitrate HLS stream end to end (default 10 min at 8 Mbps,
// about 600 MB) to check the disk-backed path and throughput. Builds its own fixture on first run.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startServer } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const minutes = Number(process.argv[2]) || 10;
const out = join(here, "fixtures", `large-${minutes}`);
if (!existsSync(join(out, "index.m3u8"))) {
  mkdirSync(out, { recursive: true });
  console.log(`Building a ${minutes}-minute fixture…`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25",
    "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", String(minutes * 60),
    "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "8M", "-minrate", "8M", "-maxrate", "8M", "-bufsize", "8M",
    "-x264-params", "nal-hrd=cbr", "-g", "50", "-pix_fmt", "yuv420p", "-c:a", "aac",
    "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod", "-hls_segment_filename", "seg%04d.ts", "index.m3u8"],
  { cwd: out });
}

const extension = join(here, "..");
const profile = mkdtempSync(join(tmpdir(), "streamlet-lite-profile-"));
const downloads = mkdtempSync(join(tmpdir(), "streamlet-lite-downloads-"));
const { server, base } = await startServer();
const context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
  downloadsPath: downloads, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
await worker.evaluate(() => true);
await new Promise((resolve) => setTimeout(resolve, 1000));
try {
  const page = await context.newPage();
  const src = `/large-${minutes}/index.m3u8`;
  await page.goto(`${base}/page/large?src=${encodeURIComponent(src)}`);
  await page.waitForTimeout(1200);
  const started = Date.now();
  const reply = await worker.evaluate(async (src) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes("/page/large"));
    const item = Object.values(await readTab(tab.id)).find((i) => i.url.endsWith(src));
    return downloadMedia({ ...item, title: tab.title, jobId: crypto.randomUUID(), tabId: tab.id })
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
  }, src);
  const seconds = (Date.now() - started) / 1000;
  if (!reply.ok) throw new Error(reply.error);
  const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration,size",
    "-of", "json", reply.output]).toString()).format;
  const mb = Number(info.size) / 1e6;
  console.log(`Saved ${mb.toFixed(0)} MB, ${Number(info.duration).toFixed(0)} s of video, in ${seconds.toFixed(1)} s ` +
    `(${(mb / seconds).toFixed(0)} MB/s)`);
  const ok = Math.abs(Number(info.duration) - minutes * 60) < 2;
  console.log(ok ? "PASS large stream" : "FAIL large stream: wrong duration");
  process.exitCode = ok ? 0 : 1;
} finally {
  await context.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
  rmSync(downloads, { recursive: true, force: true });
}
