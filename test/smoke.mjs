// node smoke.mjs — a quick check of the release download itself: builds dist/streamlet-lite.zip with
// scripts/package.sh, unzips it, loads that copy in Chromium, and checks that it starts, its popup opens
// without errors, and it can save one stream. Needs the fixtures (node fixtures.mjs).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startServer } from "./server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const unpacked = mkdtempSync(join(tmpdir(), "streamlet-lite-zip-"));
const profile = mkdtempSync(join(tmpdir(), "streamlet-lite-smoke-profile-"));
const downloads = mkdtempSync(join(tmpdir(), "streamlet-lite-smoke-downloads-"));

let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

execFileSync(join(root, "scripts", "package.sh"), { stdio: "ignore" });
execFileSync("unzip", ["-q", join(root, "dist", "streamlet-lite.zip"), "-d", unpacked]);
const extension = join(unpacked, "streamlet-lite");
const manifest = JSON.parse(readFileSync(join(extension, "manifest.json"), "utf8"));
const expected = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).version;
check("zip unpacks to a streamlet-lite folder with manifest.json", manifest.version === expected, `version ${manifest.version}`);
const missing = ["background.js", "offscreen.html", "offscreen.js", "popup.html", "content.js", "title.js",
  "engine/hosts.js", "vendor/mux.min.js", "icons/128.png", "LICENSE"].filter((file) => !existsSync(join(extension, file)));
check("zip contains every file the extension loads", !missing.length, missing.join(", "));
check("zip leaves out the tests", !existsSync(join(extension, "test")));

const { server, base } = await startServer();
const context = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: true,
  downloadsPath: downloads,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
  await worker.evaluate(() => true);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  check("background worker starts", worker.url().endsWith("/background.js"));

  const popup = await context.newPage();
  const errors = [];
  popup.on("pageerror", (error) => errors.push(String(error)));
  popup.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await popup.waitForTimeout(800);
  const summary = await popup.textContent("#summary");
  check("popup opens without errors", !errors.length && Boolean(summary), errors.join(" | ") || summary);
  await popup.close();

  const page = await context.newPage();
  await page.goto(`${base}/page/smoke?src=${encodeURIComponent("/hls-fmp4/index.m3u8")}`);
  await page.waitForTimeout(1200);
  const reply = await worker.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes("/page/smoke"));
    const item = Object.values(await readTab(tab.id)).find((i) => i.url.endsWith("/hls-fmp4/index.m3u8"));
    if (!item) return { ok: false, error: "stream not detected" };
    try {
      return await downloadMedia({ ...item, title: tab.title, jobId: crypto.randomUUID(), tabId: tab.id,
        streamQuality: "best", connections: "auto", detectedTitle: tab.title });
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });
  await page.close();
  let streams = "";
  if (reply?.ok) {
    streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0",
      reply.output]).toString().trim().split("\n").sort().join("+");
  }
  check("saves a stream as an MP4 with video and audio", reply?.ok && streams === "audio+video", reply?.error || streams);
} finally {
  await context.close();
  server.close();
  for (const dir of [unpacked, profile, downloads]) rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
