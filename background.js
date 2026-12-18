importScripts("title.js", "engine/hosts.js"); // cleanTitle(), STREAMLET_BUILD, mayFetch(), PRIVATE_URL_CONDITIONS

// Detects media per tab, keeps the job list, and saves files. Streams (HLS/DASH) are joined by the
// engine in the offscreen document; this worker hands it jobs and saves what it produces.
// State lives in chrome.storage.session because the service worker is shut down when idle.

// Any video/* or audio/* response is caught by content type; this list covers files served as
// application/octet-stream. ".ts" is left out on purpose (TypeScript sources, HLS segments).
const MEDIA_EXT =
  /\.(mp4|m4v|webm|mkv|mov|avi|wmv|flv|f4v|3gp|3g2|mpg|mpeg|mpe|m2ts|mts|ogv|asf|mp3|m4a|m4b|aac|wav|flac|ogg|oga|opus|weba|wma|aif|aiff|mka|amr)(?:$|[?#])/i;
const MANIFEST_EXT = /\.(m3u8|mpd)(?:$|[?#])/i;
const SEGMENT_EXT = /\.m4s(?:$|[?#])/i;
const MIN_BYTES = 50 * 1024; // ignore tiny clips, ad pings and thumbnails

let queue = Promise.resolve();
const serialize = (fn) => (queue = queue.then(fn, fn));

const key = (tabId) => `tab:${tabId}`;
const progressKey = (jobId) => `stream-progress:${jobId}`;
const activeJobKey = (tabId) => `active-stream-job:${tabId}`;
const engineJobKey = (jobId) => `engine-job:${jobId}`;
const engineDownloadKey = (downloadId) => `engine-download:${downloadId}`;
const JOBS_KEY = "jobs"; // every save job, whatever page it was started on
const FINISHED_JOB_KEEP_MS = 30 * 60 * 1000;
const pendingPlaylistHeaders = new Map();
const pendingJobs = new Map(); // jobId -> { resolve, reject } while the engine works on it
const cancelledJobs = new Set();

function cancelled() {
  return Object.assign(new Error("Cancelled."), { cancelled: true });
}

async function readTab(tabId) {
  const data = await chrome.storage.session.get(key(tabId));
  return data[key(tabId)] || {};
}

function addItem(tabId, item) {
  if (tabId < 0) return Promise.resolve();
  return serialize(async () => {
    const items = await readTab(tabId);
    const existing = items[item.url];
    const kind = item.kind === "playlist" || existing?.kind === "playlist" ? "playlist"
      : item.kind === "segment" || existing?.kind === "segment" ? "segment" : item.kind;
    items[item.url] = { ...existing, ...item, kind, size: item.size || existing?.size || 0 };
    await chrome.storage.session.set({ [key(tabId)]: items });
    const count = Object.keys(items).length;
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" }).catch(() => {});
    chrome.action.setBadgeText({ tabId, text: String(count) }).catch(() => {});
  });
}

// Segmented streams are served as many small video/mp4 responses that are not playable on their
// own. Peek at the first bytes and leave those out of the list.
const pieceVerdicts = new Map(); // url -> true when it is a stream piece

function isStreamPiece(bytes) {
  const tag = String.fromCharCode(...bytes.slice(4, 8));
  if (["moof", "styp", "sidx"].includes(tag)) return true; // fragmented-MP4 pieces
  if (bytes[0] === 0x1f && bytes[1] === 0x43 && bytes[2] === 0xb6 && bytes[3] === 0x75) return true; // bare WebM cluster
  return bytes.length > 188 && bytes[0] === 0x47 && bytes[188] === 0x47; // MPEG-TS packets
}

async function isPieceOfStream(url, pageUrl) {
  if (pieceVerdicts.has(url)) return pieceVerdicts.get(url);
  if (!mayFetch(url, pageUrl)) return false; // a public page cannot make the extension probe the local network
  if (pieceVerdicts.size > 2000) pieceVerdicts.clear();
  let verdict = false;
  const controller = new AbortController();
  try {
    // redirect "manual": a redirect is never followed, so it cannot lead to a local-network address
    const res = await fetch(url, { headers: { Range: "bytes=0-399" }, credentials: "omit", redirect: "manual",
      signal: controller.signal });
    if (!res.ok) return false;
    const { value } = await res.body.getReader().read();
    verdict = Boolean(value) && isStreamPiece(value);
  } catch {
    // Can't tell (blocked, offline): keep it listed as an ordinary file.
  } finally {
    controller.abort();
  }
  pieceVerdicts.set(url, verdict);
  return verdict;
}

async function addChecked(tabId, item) {
  if (item.kind === "playlist" || MANIFEST_EXT.test(item.url)) {
    return addItem(tabId, { ...item, kind: "playlist" });
  }
  const piece = item.kind === "segment" || (await isPieceOfStream(item.url, item.referer));
  if (piece) return;
  return addItem(tabId, item);
}

function clearTab(tabId) {
  return serialize(async () => {
    await chrome.storage.session.remove(key(tabId));
    chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  });
}

function header(headers, name) {
  return headers?.find((h) => h.name.toLowerCase() === name)?.value || "";
}

function totalSize(headers) {
  const range = header(headers, "content-range"); // "bytes 0-1023/98765"
  const total = range.split("/")[1];
  if (total && total !== "*") return Number(total) || 0;
  return Number(header(headers, "content-length")) || 0;
}

function recordSegment(tabId, url, size) {
  if (!size) return;
  return serialize(async () => {
    const items = await readTab(tabId);
    const playlist = Object.values(items)
      .filter((item) => item.kind === "playlist" && item.seenAt)
      .sort((a, b) => b.seenAt - a.seenAt)[0];
    if (!playlist) return;
    const seen = playlist.observedSegmentUrls || [];
    if (seen.includes(url) || seen.length >= 30) return;
    playlist.observedSegmentUrls = [...seen, url];
    playlist.observedBytes = (playlist.observedBytes || 0) + size;
    await chrome.storage.session.set({ [key(tabId)]: items });
  });
}

// Capture only the Referer and Origin sent by the page's player. They are used only when the user
// saves that stream; cookies and authorization are never copied.
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || details.method !== "GET") return;
    const headers = {};
    for (const { name, value } of details.requestHeaders || []) {
      const lower = name.toLowerCase();
      if ((lower === "referer" || lower === "origin") && value) headers[lower] = value;
    }
    if (Object.keys(headers).length) pendingPlaylistHeaders.set(details.requestId, headers);
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["requestHeaders", "extraHeaders"]
);

const clearPendingHeaders = ({ requestId }) => pendingPlaylistHeaders.delete(requestId);
chrome.webRequest.onCompleted.addListener(clearPendingHeaders, { urls: ["<all_urls>"] });
chrome.webRequest.onErrorOccurred.addListener(clearPendingHeaders, { urls: ["<all_urls>"] });

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const requestHeaders = pendingPlaylistHeaders.get(details.requestId) || {};
    pendingPlaylistHeaders.delete(details.requestId);
    if (details.tabId < 0 || details.method !== "GET") return;
    if (details.statusCode !== 200 && details.statusCode !== 206) return;

    const type = header(details.responseHeaders, "content-type").split(";")[0].trim().toLowerCase();
    const isManifest = MANIFEST_EXT.test(details.url) || /mpegurl|dash\+xml/.test(type);
    const isFile =
      type.startsWith("video/") || type.startsWith("audio/") || MEDIA_EXT.test(details.url);
    if (isManifest) {
      addItem(details.tabId, { url: details.url, kind: "playlist", type, size: 0,
        headers: requestHeaders, referer: requestHeaders.referer || details.initiator,
        seenAt: Date.now() });
      return;
    }
    if (SEGMENT_EXT.test(details.url) || /\.ts(?:$|[?#])/i.test(details.url) ||
        type === "video/mp2t" || type === "video/mpegts") {
      recordSegment(details.tabId, details.url, totalSize(details.responseHeaders));
      return;
    }
    if (!isFile) return;

    const size = totalSize(details.responseHeaders);
    if (size && size < MIN_BYTES) return;
    addChecked(details.tabId, {
      url: details.url,
      kind: type.startsWith("audio/") ? "audio" : "video",
      type,
      size,
      headers: requestHeaders,
      referer: requestHeaders.referer || details.initiator,
    });
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"]
);

// A new top-level navigation starts a fresh list. The main-frame request always comes before the new
// page's own requests (tabs.onUpdated "loading" can arrive after them and wipe what they found).
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId >= 0) clearTab(details.tabId);
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);
chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

function safeName(name) {
  return String(name || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim()
    .replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 120);
}

// Only media extensions are ever used for a saved file, whatever the server claims, so a hostile
// server cannot get an executable or installer saved under a video's name.
const TYPE_EXTENSIONS = {
  "video/mp4": "mp4", "video/webm": "webm", "video/ogg": "ogv", "video/quicktime": "mov",
  "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/x-flv": "flv", "video/x-ms-wmv": "wmv",
  "video/3gpp": "3gp", "video/3gpp2": "3g2", "video/mpeg": "mpg", "audio/mpeg": "mp3", "audio/mp4": "m4a",
  "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/flac": "flac", "audio/ogg": "ogg", "audio/opus": "opus", "audio/webm": "weba",
  "audio/x-ms-wma": "wma", "audio/x-matroska": "mka",
};

function extensionOf(url, type) {
  const fromUrl = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1];
  if (fromUrl && MEDIA_EXT.test(`.${fromUrl}`)) return fromUrl.toLowerCase();
  return TYPE_EXTENSIONS[type] || (type?.startsWith("audio/") ? "m4a" : "mp4");
}

// An ordinary file goes to Chrome's own download manager, which sends the site's cookies, applies
// Safe Browsing and marks the file as downloaded from the internet.
async function downloadFile({ url, title, mediaType }) {
  if (!/^https?:/i.test(url)) throw new Error("Only HTTP and HTTPS files can be saved.");
  const base = safeName(title || decodeURIComponent(new URL(url).pathname.split("/").pop() || "") || "video")
    .replace(/\.[a-z0-9]{2,5}$/i, "");
  const filename = `${base || "video"}.${extensionOf(url, mediaType)}`;
  await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "uniquify" });
  return { ok: true };
}

// --- the job list -------------------------------------------------------------------------------

// A save keeps running when its tab navigates or closes, so the popup lists jobs separately from
// the per-tab source list.
function registerJob(jobId, title, url) {
  if (!jobId) return Promise.resolve();
  return serialize(async () => {
    const { [JOBS_KEY]: jobs = {} } = await chrome.storage.session.get(JOBS_KEY);
    // A retry replaces the failed or cancelled attempts at the same URL instead of listing it twice.
    const earlier = Object.values(jobs).filter((job) => job.url === url && job.jobId !== jobId);
    const progress = await chrome.storage.session.get(earlier.map((job) => progressKey(job.jobId)));
    for (const job of earlier) {
      if (!["failed", "cancelled"].includes(progress[progressKey(job.jobId)]?.phase)) continue;
      delete jobs[job.jobId];
      await chrome.storage.session.remove(progressKey(job.jobId));
    }
    jobs[jobId] = { jobId, title, url, startedAt: jobs[jobId]?.startedAt || Date.now() };
    await chrome.storage.session.set({ [JOBS_KEY]: jobs });
  });
}

function forgetJob(jobId) {
  if (!jobId) return Promise.resolve();
  return serialize(async () => {
    const { [JOBS_KEY]: jobs = {} } = await chrome.storage.session.get(JOBS_KEY);
    delete jobs[jobId];
    await chrome.storage.session.set({ [JOBS_KEY]: jobs });
    await chrome.storage.session.remove(progressKey(jobId));
  });
}

async function listJobs(tabId) {
  const { [JOBS_KEY]: jobs = {} } = await chrome.storage.session.get(JOBS_KEY);
  const progress = await chrome.storage.session.get(Object.keys(jobs).map(progressKey));
  const active = (await chrome.storage.session.get(activeJobKey(tabId)))[activeJobKey(tabId)];
  const kept = [];
  const expired = [];
  for (const job of Object.values(jobs)) {
    const current = progress[progressKey(job.jobId)] || null;
    const finished = ["complete", "failed", "cancelled"].includes(current?.phase);
    if (finished && Date.now() - current.updatedAt > FINISHED_JOB_KEEP_MS) expired.push(job.jobId);
    else kept.push({ ...job, progress: current, activeForTab: job.jobId === active });
  }
  if (expired.length) {
    // Re-read inside the queue: a job registered since the read above must not be overwritten.
    await serialize(async () => {
      const { [JOBS_KEY]: latest = {} } = await chrome.storage.session.get(JOBS_KEY);
      for (const jobId of expired) delete latest[jobId];
      await chrome.storage.session.set({ [JOBS_KEY]: latest });
    });
  }
  return kept.sort((a, b) => b.startedAt - a.startedAt);
}

async function setStreamProgress(jobId, progress, tabId) {
  if (!jobId) return;
  const values = { [progressKey(jobId)]: { ...progress, jobId, updatedAt: Date.now() } };
  if (tabId != null) values[activeJobKey(tabId)] = jobId;
  await chrome.storage.session.set(values);
}

async function activeStreamProgress(tabId) {
  const active = await chrome.storage.session.get(activeJobKey(tabId));
  const jobId = active[activeJobKey(tabId)];
  if (!jobId) return null;
  const data = await chrome.storage.session.get(progressKey(jobId));
  return data[progressKey(jobId)] || null;
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/128.png"),
    title,
    message,
  });
}

// --- the engine (offscreen document) -----------------------------------------------------------

const DEFAULT_SETTINGS = { streamQuality: "1080", connections: "auto" };

async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(DEFAULT_SETTINGS)) };
}

let creatingOffscreen = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length) return;
  creatingOffscreen ??= chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Joins downloaded video pieces into one MP4 file and hands it to the download manager.",
  }).finally(() => {
    creatingOffscreen = null;
  });
  await creatingOffscreen;
}

// The offscreen page loads its scripts after createDocument() resolves, so the first message may
// arrive before it listens; retry briefly.
async function toOffscreen(message) {
  await ensureOffscreen();
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await chrome.runtime.sendMessage({ target: "offscreen", ...message });
      if (reply !== undefined) return reply;
    } catch (error) {
      if (attempt >= 30) throw error;
    }
    if (attempt >= 30) throw new Error("The save engine did not start.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readEngineJob(jobId) {
  return (await chrome.storage.session.get(engineJobKey(jobId)))[engineJobKey(jobId)] || null;
}

// Session rules for one engine job, all limited to requests this extension makes outside any tab (the
// engine's), so pages are unaffected. Each job owns a run of ids: ruleId for its headers, then the
// guard's (one allow rule, or one block rule per local-address condition).
const GUARD_IDS = PRIVATE_URL_CONDITIONS.length;
const jobRuleIds = (job) => Array.from({ length: 1 + GUARD_IDS }, (_, i) => job.ruleId + i);
const ENGINE_REQUESTS = { initiatorDomains: [chrome.runtime.id], tabIds: [-1], resourceTypes: ["xmlhttprequest", "other"] };

function pageIsPrivate(pageUrl) {
  try {
    const page = new URL(pageUrl);
    return /^https?:$/.test(page.protocol) && isPrivatePage(page.hostname);
  } catch {
    return false;
  }
}

// Called by the engine before its first request and again as it learns more hosts. The guard stops
// redirects to the local network, which the engine cannot see (see PRIVATE_URL_CONDITIONS): for a job from a
// public page it blocks local addresses; for one from a private page it allows that job's own hosts over
// any other job's block. The block must be in place before the engine fetches, so failing to add it
// fails the job; the header rule and the allow rule are best effort.
async function setJobHeaders(jobId, hosts) {
  await serialize(async () => {
    const job = await readEngineJob(jobId);
    if (!job) throw new Error("Unknown job.");
    const allHosts = [...new Set([...(job.hosts || []), ...hosts])].filter(Boolean);
    if (!job.ruleId) {
      const { nextRuleId = 1 } = await chrome.storage.session.get("nextRuleId");
      job.ruleId = nextRuleId;
      await chrome.storage.session.set({ nextRuleId: nextRuleId + 1 + GUARD_IDS });
    }
    job.hosts = allHosts;
    await chrome.storage.session.set({ [engineJobKey(jobId)]: job });
    const guardIds = jobRuleIds(job).slice(1);
    if (!pageIsPrivate(job.referer)) {
      if (!job.guarded) {
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: guardIds,
          addRules: PRIVATE_URL_CONDITIONS.map((condition, i) => ({ id: guardIds[i], priority: 1,
            action: { type: "block" }, condition: { ...condition, ...ENGINE_REQUESTS } })),
        });
        job.guarded = true;
        await chrome.storage.session.set({ [engineJobKey(jobId)]: job });
      }
    } else if (allHosts.length) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [guardIds[0]],
        addRules: [{ id: guardIds[0], priority: 2, action: { type: "allow" },
          condition: { requestDomains: allHosts, ...ENGINE_REQUESTS } }],
      }).catch(() => {});
    }
    if (!job.referer || !/^https?:/i.test(job.referer)) return;
    let origin = job.origin;
    if (!origin || !/^https?:/i.test(origin)) origin = new URL(job.referer).origin;
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [job.ruleId],
      addRules: [{
        id: job.ruleId,
        priority: 3, // above the allow rule, which would otherwise switch header changes off
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "referer", operation: "set", value: job.referer },
            { header: "origin", operation: "set", value: origin },
          ],
        },
        condition: { requestDomains: allHosts, ...ENGINE_REQUESTS },
      }],
    }).catch(() => {});
  });
}

async function endEngineJob(jobId) {
  const job = await readEngineJob(jobId);
  if (job?.ruleId) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: jobRuleIds(job) }).catch(() => {});
  }
  await chrome.storage.session.remove(engineJobKey(jobId));
  cancelledJobs.delete(jobId);
}

function settle(jobId, error, result) {
  const pending = pendingJobs.get(jobId);
  pendingJobs.delete(jobId);
  if (!pending) return;
  if (error) pending.reject(error);
  else pending.resolve(result);
}

async function onEngineEvent(message) {
  const { jobId, event } = message;
  const job = await readEngineJob(jobId);
  if (!job) return;
  if (event === "progress") {
    if (!cancelledJobs.has(jobId)) await setStreamProgress(jobId, message.progress, job.tabId);
    return;
  }
  if (event === "failed") {
    await setStreamProgress(jobId, { phase: message.cancelled ? "cancelled" : "failed", url: job.url,
      error: message.error }, job.tabId);
    if (!message.cancelled) notify(`stream-${jobId}`, "Couldn't save the video", message.error || "");
    await endEngineJob(jobId);
    settle(jobId, message.cancelled ? cancelled() : new Error(message.error || "Could not save the stream."));
    return;
  }
  if (event === "done") {
    await setStreamProgress(jobId, { phase: "finalizing", url: job.url, percent: 100,
      writtenBytes: message.size, transferMode: "saving to Downloads" }, job.tabId);
    try {
      const downloadId = await chrome.downloads.download({ url: message.blobUrl, filename: message.filename,
        saveAs: false, conflictAction: "uniquify" });
      await chrome.storage.session.set({ [engineDownloadKey(downloadId)]: { jobId, result: {
        size: message.size, qualityLabel: message.qualityLabel, mode: message.mode, note: message.note,
        variantUrls: message.variantUrls } } });
    } catch (error) {
      await toOffscreen({ type: "release", jobId }).catch(() => {});
      await setStreamProgress(jobId, { phase: "failed", url: job.url, error: String(error?.message || error) }, job.tabId);
      await endEngineJob(jobId);
      settle(jobId, error);
    }
  }
}

// The finished file has been copied to Downloads (or the copy failed): free the temporary file.
chrome.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  const entry = (await chrome.storage.session.get(engineDownloadKey(delta.id)))[engineDownloadKey(delta.id)];
  if (!entry) return;
  await chrome.storage.session.remove(engineDownloadKey(delta.id));
  const { jobId, result } = entry;
  const job = await readEngineJob(jobId);
  await toOffscreen({ type: "release", jobId }).catch(() => {});
  const [item] = await chrome.downloads.search({ id: delta.id });
  if (state === "complete") {
    const output = item?.filename || "";
    await setStreamProgress(jobId, { phase: "complete", url: job?.url, output, size: result.size,
      qualityLabel: result.qualityLabel, transferMode: result.mode, note: result.note, percent: 100 }, job?.tabId);
    notify(`stream-${jobId}`, "MP4 ready", output.split(/[\\/]/).pop() || "Saved to Downloads");
    await endEngineJob(jobId);
    settle(jobId, null, { ok: true, output, ...result });
  } else {
    const error = `Saving to Downloads failed${item?.error ? ` (${item.error})` : ""}.`;
    await setStreamProgress(jobId, { phase: "failed", url: job?.url, error }, job?.tabId);
    await endEngineJob(jobId);
    settle(jobId, new Error(error));
  }
});

async function saveStream({ url, title, referer, headers, jobId, tabId, streamQuality, connections }) {
  if (!/^https?:/i.test(url)) throw new Error("Only HTTP and HTTPS streams can be saved.");
  const settings = await getSettings();
  const quality = streamQuality || settings.streamQuality;
  const fixed = (connections ?? settings.connections) === "auto" ? 0 : Number(connections ?? settings.connections) || 0;
  if (cancelledJobs.has(jobId)) throw cancelled();
  await registerJob(jobId, title, url);
  await setStreamProgress(jobId, { phase: "starting", url }, tabId);
  await chrome.storage.session.set({ [engineJobKey(jobId)]: {
    jobId, tabId, url, title, referer: headers?.referer || referer || "", origin: headers?.origin || "",
  } });
  const done = new Promise((resolve, reject) => pendingJobs.set(jobId, { resolve, reject }));
  try {
    await toOffscreen({ type: "start", job: { jobId, url, title: title || "video", referer: headers?.referer || referer || "",
      quality, connections: Math.min(64, Math.max(0, fixed)) } });
  } catch (error) {
    pendingJobs.delete(jobId);
    await setStreamProgress(jobId, { phase: "failed", url, error: String(error?.message || error) }, tabId);
    await endEngineJob(jobId);
    throw error;
  }
  return done;
}

async function downloadMedia(options) {
  const title = cleanTitle(options.title); // the saved file is named after the video, not the site
  if (options.kind !== "playlist") return downloadFile({ ...options, title });
  return saveStream({ ...options, title });
}

// --- page lists ---------------------------------------------------------------------------------

// Reads a playlist to tell the master (lists the renditions) from a rendition (lists the pieces), so the
// popup can show which one is the video and which are parts of it. Failures leave the item unclassified.
async function probePlaylist(item) {
  if (!mayFetch(item.url, item.referer)) return {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    // A redirected playlist is left unclassified rather than followed to an address that was not checked.
    const res = await fetch(item.url, { signal: controller.signal, credentials: "omit", redirect: "manual" });
    if (!res.ok) return {};
    const text = (await res.text()).slice(0, 500000);
    if (!text.includes("#EXTM3U")) {
      return /<MPD[\s>]/.test(text) ? { role: "master", renditions: [] } : {};
    }
    const lines = text.split(/\r?\n/).map((line) => line.trim());
    const resolve = (ref) => {
      try {
        return new URL(ref, item.url).href;
      } catch {
        return "";
      }
    };
    if (text.includes("#EXT-X-STREAM-INF")) {
      const renditions = [];
      lines.forEach((line, i) => {
        if (!line.startsWith("#EXT-X-STREAM-INF")) return;
        const next = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
        const height = Number(line.match(/RESOLUTION=\d+x(\d+)/)?.[1]) || 0;
        if (next) renditions.push({ url: resolve(next), height });
      });
      for (const line of lines) {
        const audio = line.startsWith("#EXT-X-MEDIA") && line.match(/URI="([^"]+)"/)?.[1];
        if (audio) renditions.push({ url: resolve(audio), height: 0 });
      }
      return { role: "master", renditions };
    }
    let duration = 0;
    for (const line of lines) duration += Number(line.match(/^#EXTINF:([\d.]+)/)?.[1]) || 0;
    return { role: "media", duration: Math.round(duration) };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

async function describePlaylists(tabId, items) {
  const unknown = items.filter((item) => item.kind === "playlist" && !item.role && !item.probed);
  if (!unknown.length) return items;
  const probes = await Promise.all(unknown.map(async (item) => [item.url, await probePlaylist(item)]));
  await serialize(async () => {
    const stored = await readTab(tabId);
    for (const [url, probe] of probes) if (stored[url]) Object.assign(stored[url], probe, { probed: true });
    await chrome.storage.session.set({ [key(tabId)]: stored });
  });
  const byUrl = new Map(probes);
  return items.map((item) => (byUrl.has(item.url) ? { ...item, ...byUrl.get(item.url), probed: true } : item));
}

function isMasterPlaylist(item) {
  return item.kind === "playlist" && (item.role === "master" || /\/master\.m3u8$/i.test(new URL(item.url).pathname));
}

const resourceOf = (url) => {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
};

async function downloadAll(tabId, title, referer, jobId, streamQuality, choices = {}) {
  // Players ask for the master playlist before its variants, so the earliest-seen playlist goes first.
  const items = Object.values(await serialize(() => readTab(tabId)))
    .filter((item) => item.kind !== "segment")
    .sort((a, b) => (a.kind === "playlist") - (b.kind === "playlist") ||
      Number(isMasterPlaylist(b)) - Number(isMasterPlaylist(a)) ||
      (a.seenAt || 0) - (b.seenAt || 0));
  const results = [];
  const covered = new Set(); // renditions of a master that was already saved

  for (const item of items) {
    if (cancelledJobs.has(jobId)) {
      results.push({ url: item.url, ok: false, cancelled: true, error: "Cancelled." });
      continue;
    }
    if (covered.has(resourceOf(item.url))) {
      results.push({ url: item.url, ok: true, skipped: true });
      continue;
    }
    try {
      // Each stream is its own engine job; the popup follows them through the shared job id's row.
      const streamJob = item.kind === "playlist" ? crypto.randomUUID() : null;
      if (streamJob) await chrome.storage.session.set({ [`batch:${jobId}`]: streamJob });
      const result = await downloadMedia({ ...item, title: item.title || title,
        referer: item.referer || referer, jobId: streamJob || jobId, tabId, streamQuality, ...choices });
      results.push({ url: item.url, ok: true, output: result?.output, size: result?.size,
        qualityLabel: result?.qualityLabel, mode: result?.mode });
      for (const variant of result?.variantUrls || []) covered.add(resourceOf(variant));
    } catch (err) {
      results.push({ url: item.url, ok: false, cancelled: Boolean(err?.cancelled),
        error: String(err?.message || err) });
    }
  }
  await chrome.storage.session.remove(`batch:${jobId}`);
  return { results };
}

async function cancelJob(jobId) {
  // "Download all" uses one id for the batch; the stream being saved has its own engine job.
  const batch = (await chrome.storage.session.get(`batch:${jobId}`))[`batch:${jobId}`];
  for (const id of [jobId, batch].filter(Boolean)) {
    cancelledJobs.add(id);
    if (await readEngineJob(id)) await toOffscreen({ type: "cancel", jobId: id }).catch(() => {});
  }
}

// --- messages -----------------------------------------------------------------------------------

const PAGE_MESSAGES = new Set(["found", "downloadBest"]); // the only ones a content script may send

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== "string") return;
  // Extension pages (the popup, also when opened in a tab, and the engine) vs content scripts in web pages.
  const fromExtension = (sender.url || "").startsWith(chrome.runtime.getURL(""));
  const fromPage = !fromExtension && Boolean(sender.tab);
  const fromEngine = fromExtension && !sender.tab && sender.url === chrome.runtime.getURL("offscreen.html");
  if (msg.target === "offscreen") return; // addressed to the engine
  if (fromPage && !PAGE_MESSAGES.has(msg.type)) return;
  if (!fromPage && !fromExtension) return;

  if (msg.type === "engine" && fromEngine) {
    onEngineEvent(msg).finally(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "engine-headers" && fromEngine) {
    setJobHeaders(msg.jobId, Array.isArray(msg.hosts) ? msg.hosts.slice(0, 200) : [])
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === "build") {
    sendResponse({ build: STREAMLET_BUILD });
    return;
  }
  if (msg.type === "found" && fromPage) {
    const items = (Array.isArray(msg.items) ? msg.items : []).slice(0, 200)
      .filter((item) => typeof item?.url === "string" && /^https?:/i.test(item.url) && mayFetch(item.url, sender.url));
    Promise.all(items.map((item) => addChecked(sender.tab.id, {
      url: item.url, kind: ["audio", "video", "playlist"].includes(item.kind) ? item.kind : "video",
      title: String(msg.title || "").slice(0, 300), referer: sender.url,
    }))).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "list") {
    serialize(() => readTab(msg.tabId))
      .then((items) => describePlaylists(msg.tabId, Object.values(items)))
      .then((items) => sendResponse({ items }));
    return true;
  }
  if (msg.type === "remove") {
    // Takes a cancelled or failed source off the page's list (it comes back if the page requests it again).
    serialize(async () => {
      const items = await readTab(msg.tabId);
      delete items[msg.url];
      await chrome.storage.session.set({ [key(msg.tabId)]: items });
      const count = Object.keys(items).length;
      chrome.action.setBadgeText({ tabId: msg.tabId, text: count ? String(count) : "" }).catch(() => {});
    }).then(() => forgetJob(msg.jobId)).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "forgetJob") {
    forgetJob(msg.jobId).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "jobs") {
    listJobs(msg.tabId).then((jobs) => sendResponse({ jobs }), () => sendResponse({ jobs: [] }));
    return true;
  }
  if (msg.type === "streamProgress") {
    const lookup = msg.jobId
      ? chrome.storage.session.get(`batch:${msg.jobId}`).then((data) => data[`batch:${msg.jobId}`] || msg.jobId)
      : chrome.storage.session.get(activeJobKey(msg.tabId)).then((data) => data[activeJobKey(msg.tabId)]);
    lookup.then(async (jobId) => {
      if (!jobId) return sendResponse(null);
      const data = await chrome.storage.session.get(progressKey(jobId));
      sendResponse(data[progressKey(jobId)] || null);
    });
    return true;
  }
  if (msg.type === "download") {
    downloadMedia(msg).then(
      (result) => sendResponse({ ok: true, output: result?.output, size: result?.size,
        qualityLabel: result?.qualityLabel, mode: result?.mode, note: result?.note || "" }),
      (err) => sendResponse({ ok: false, cancelled: Boolean(err?.cancelled),
        error: String(err?.message || err) })
    );
    return true;
  }
  if (msg.type === "cancel") {
    const lookup = msg.jobId
      ? Promise.resolve(msg.jobId)
      : chrome.storage.session.get(activeJobKey(msg.tabId)).then((data) => data[activeJobKey(msg.tabId)]);
    lookup.then(async (jobId) => {
      if (jobId) await cancelJob(jobId);
      sendResponse({ ok: Boolean(jobId) });
    });
    return true;
  }
  if (msg.type === "downloadBest" && fromPage) {
    const tabId = sender.tab.id;
    (async () => {
      const active = await activeStreamProgress(tabId);
      if (active && !["complete", "failed", "cancelled"].includes(active.phase)) {
        sendResponse({ ok: true, jobId: active.jobId, alreadyRunning: true });
        return;
      }
      const items = await serialize(() => readTab(tabId));
      const sources = Object.values(items).filter((item) => item.kind !== "segment");
      sources.sort((a, b) => Number(isMasterPlaylist(b)) - Number(isMasterPlaylist(a)) ||
        Number(b.kind === "playlist") - Number(a.kind === "playlist") ||
        (b.seenAt || b.size || 0) - (a.seenAt || a.size || 0));
      const fallback = typeof msg.fallbackUrl === "string" && /^https?:/i.test(msg.fallbackUrl) ? msg.fallbackUrl : "";
      const source = sources[0] || (fallback ? { url: fallback, kind: "video", type: "" } : null);
      if (!source) {
        sendResponse({ ok: false, error: "Play the video first so Streamlet Lite can detect its stream." });
        return;
      }
      const jobId = crypto.randomUUID();
      sendResponse({ ok: true, jobId, kind: source.kind });
      downloadMedia({ ...source, title: source.title || String(msg.title || ""), referer: source.referer || sender.url,
        jobId, tabId }).catch(() => {});
    })();
    return true;
  }
  if (msg.type === "downloadAll") {
    downloadAll(msg.tabId, msg.title, msg.referer, msg.jobId, msg.streamQuality,
      { connections: msg.connections }).then(
      sendResponse,
      (err) => sendResponse({ error: String(err?.message || err) })
    );
    return true;
  }
});
