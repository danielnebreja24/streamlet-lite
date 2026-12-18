// The save engine. Runs in an offscreen document so a save keeps going after the popup closes.
// For each job: read the playlist, fetch the pieces in parallel, decrypt AES-128, turn MPEG-TS into
// fragmented MP4 (mux.js), stage every track in the private file system, then merge the tracks into one
// MP4 and hand a blob URL of it to the background worker, which saves it with chrome.downloads.

import { Cancelled, HttpStatusError, MAX_PLAYLIST_BYTES, MAX_SEGMENTS, httpUrl, safeName } from "./engine/util.js";
import { Gate, fetchBytes, fetchText, runJobs } from "./engine/net.js";
import { isMasterPlaylist, parseMaster, parseMedia } from "./engine/hls.js";
import { planDash } from "./engine/dash.js";
import { indexSource, merge, sniff } from "./engine/mp4.js";
import * as store from "./engine/store.js";

const WHOLE_FILE_CHUNK = 8 * 1024 * 1024;
const MAX_WHOLE_FILE_BYTES = 64 * 1024 ** 3; // 64 GB
const controllers = new Map(); // jobId -> AbortController
const outputs = new Map(); // jobId -> blob URL of the finished file

// A new offscreen document means no job is running: anything left on disk is from an earlier session.
const ready = store.removeAll();

function send(jobId, event, data = {}) {
  return chrome.runtime.sendMessage({ type: "engine", jobId, event, ...data }).catch(() => {});
}

// fetch() cannot set Referer or Origin, so the background worker adds a declarativeNetRequest rule for
// this job's hosts that sets them to what the page's own player sent. The same call puts in place the
// rule that stops redirects to the local network; without it the job must not fetch anything.
async function allowHosts(jobId, urls) {
  const hosts = [...new Set(urls.map((url) => new URL(url).hostname))];
  const reply = await chrome.runtime.sendMessage({ type: "engine-headers", jobId, hosts }).catch(() => null);
  if (!reply?.ok) throw new Error("Streamlet Lite could not prepare this save. Reload the page and try again.");
}

function describeError(error) {
  if (error instanceof HttpStatusError) {
    if (error.status === 403) return "The video server denied access (HTTP 403). Reload the page, play the video, then try again.";
    if (error.status === 404 || error.status === 410) {
      return `The video link has expired (HTTP ${error.status}). Reload the page, play the video, then try again.`;
    }
    return `The video server answered HTTP ${error.status}.`;
  }
  if (error instanceof TypeError) return "Could not reach the video server. Check your connection, then try again.";
  if (error?.name === "QuotaExceededError") return "Not enough free disk space to save this video.";
  return String(error?.message || error);
}

// --- planning -----------------------------------------------------------------------------------

async function loadMedia(url, signal, pageUrl) {
  const { text, url: finalUrl } = await fetchText(url, { signal, pageUrl, maxBytes: MAX_PLAYLIST_BYTES });
  return parseMedia(text, finalUrl);
}

function hlsTrack(media) {
  const jobs = [];
  if (media.init) jobs.push(media.init);
  jobs.push(...media.segments);
  return { jobs };
}

// A DASH representation stored as one file: fetched as 8 MB byte ranges when the server allows it.
async function wholeFileTrack(url, signal, pageUrl) {
  try {
    const { headers } = await fetchBytes(url, { range: [0, 0], signal, pageUrl });
    const total = Number((headers.get("content-range") || "").split("/")[1]) || 0;
    if (total > 0) {
      if (total > MAX_WHOLE_FILE_BYTES || Math.ceil(total / WHOLE_FILE_CHUNK) > MAX_SEGMENTS) {
        throw new Error("The server reports an implausibly large file, so it was not saved.");
      }
      if ((await store.freeSpace()) < total * 2.2) {
        throw new Error("Not enough free disk space to save this video (it needs about twice its size while saving).");
      }
      const jobs = [];
      for (let start = 0; start < total; start += WHOLE_FILE_CHUNK) {
        jobs.push({ url, range: [start, Math.min(start + WHOLE_FILE_CHUNK, total) - 1] });
      }
      return { jobs, bytes: total };
    }
  } catch (error) {
    if (error instanceof Cancelled || !(error instanceof HttpStatusError || error instanceof TypeError ||
        /byte range/.test(error?.message))) throw error;
  }
  return { jobs: [{ url }] };
}

async function planJob(job, signal) {
  const pageUrl = job.referer;
  const { text, url } = await fetchText(httpUrl(job.url), { signal, pageUrl, maxBytes: MAX_PLAYLIST_BYTES });
  if (text.includes("#EXTM3U")) {
    if (!isMasterPlaylist(text)) {
      const media = parseMedia(text, url);
      return { tracks: [hlsTrack(media)], info: {}, variantUrls: [], duration: media.duration };
    }
    const master = parseMaster(text, url, job.quality);
    await allowHosts(job.jobId, [master.videoUrl, ...(master.audioUrl ? [master.audioUrl] : [])]);
    const [video, audio] = await Promise.all([
      loadMedia(master.videoUrl, signal, pageUrl),
      master.audioUrl ? loadMedia(master.audioUrl, signal, pageUrl) : null,
    ]);
    const tracks = [hlsTrack(video)];
    if (audio) tracks.push(hlsTrack(audio));
    return { tracks, info: master.info, variantUrls: master.variantUrls, duration: video.duration };
  }
  if (/<MPD[\s>]/.test(text)) {
    const dash = planDash(text, url, job.quality, (xml) => new DOMParser().parseFromString(xml, "application/xml"));
    const tracks = [];
    for (const track of dash.tracks) {
      if (track.wholeFile) {
        await allowHosts(job.jobId, [track.wholeFile]);
        tracks.push(await wholeFileTrack(track.wholeFile, signal, pageUrl));
      } else {
        tracks.push({ jobs: [...(track.init ? [{ url: track.init }] : []), ...track.segments.map((segment) => ({ url: segment }))] });
      }
    }
    return { tracks, info: dash.info, variantUrls: [], duration: dash.duration };
  }
  throw new Error("The address did not return an HLS or DASH playlist. Reload the page and play the video again.");
}

// --- per-track processing -----------------------------------------------------------------------

class TrackPipeline {
  constructor(file, signal, pageUrl) {
    this.file = file;
    this.signal = signal;
    this.pageUrl = pageUrl;
    this.kind = null;
    this.keys = new Map();
    this.transmuxer = null;
    this.out = [];
    this.initWritten = false;
  }

  key(uri) {
    if (!this.keys.has(uri)) {
      this.keys.set(uri, fetchBytes(uri, { signal: this.signal, pageUrl: this.pageUrl }).then(({ bytes }) => {
        if (bytes.length !== 16) throw new Error("The stream's decryption key is not valid.");
        return crypto.subtle.importKey("raw", bytes, "AES-CBC", false, ["decrypt"]);
      }));
    }
    return this.keys.get(uri);
  }

  async push(job, bytes) {
    if (this.signal.aborted) throw new Cancelled();
    if (job.key) {
      const key = await this.key(job.key.uri);
      bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: job.key.iv }, key, bytes));
    }
    if (!this.kind) {
      this.kind = sniff(bytes);
      if (this.kind === "unknown") {
        throw new Error("The server sent something that is not video. Reload the page, play the video, then try again.");
      }
    }
    if (this.kind === "mp4") {
      await this.file.write(bytes);
      return;
    }
    if (!this.transmuxer) {
      // Original timestamps are kept so separate video and audio tracks line up; merge() rebases them.
      this.transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true, remux: true });
      this.transmuxer.on("data", (segment) => {
        if (!this.initWritten && segment.initSegment?.length) {
          this.out.push(segment.initSegment);
          this.initWritten = true;
        }
        if (this.initWritten && segment.data?.length) this.out.push(segment.data);
      });
    }
    this.transmuxer.push(bytes);
    this.transmuxer.flush();
    const chunks = this.out.splice(0);
    for (const chunk of chunks) await this.file.write(chunk);
  }
}

// --- one save -----------------------------------------------------------------------------------

async function save(job, plan, signal, progress) {
  const dir = await store.jobDir(job.jobId);
  const keyUris = plan.tracks.flatMap((track) => track.jobs.map((item) => item.key?.uri).filter(Boolean));
  await allowHosts(job.jobId, [...plan.tracks.flatMap((track) => track.jobs.map((item) => item.url)), ...keyUris]);

  const bandwidth = plan.info.selectedBandwidth || 0;
  const plannedBytes = plan.tracks.reduce((sum, track) => sum + (track.bytes || 0), 0);
  const estimate = plannedBytes || (bandwidth && plan.duration ? Math.round(bandwidth * plan.duration / 8) : 0);
  if (estimate && (await store.freeSpace()) < estimate * 2.2) {
    throw new Error("Not enough free disk space to save this video (it needs about twice its size while saving).");
  }

  const total = plan.tracks.reduce((sum, track) => sum + track.jobs.length, 0);
  const base = { qualityLabel: plan.info.qualityLabel, durationSeconds: plan.duration, transferMode: "parallel" };
  progress({ phase: "saving", percent: 0, totalSegments: total, segmentsDownloaded: 0, estimatedSize: estimate, ...base });

  const files = [];
  const pipelines = [];
  for (let i = 0; i < plan.tracks.length; i++) {
    files.push(await store.createFile(dir, `track${i}.mp4`));
    pipelines.push(new TrackPipeline(files[i], signal, job.referer));
  }
  const gate = new Gate(Number(job.connections) || 0);
  try {
    await runJobs(plan.tracks.map((track, i) => ({
      jobs: track.jobs,
      consume: (index, bytes) => pipelines[i].push(track.jobs[index], bytes),
    })), {
      gate, signal, pageUrl: job.referer,
      onProgress: (stats) => {
        const fraction = stats.total ? stats.completed / stats.total : 0;
        progress({
          phase: "saving", ...base,
          percent: fraction * 97,
          segmentsDownloaded: stats.completed, totalSegments: stats.total,
          connections: stats.connections, throttleReason: stats.throttleReason,
          writtenBytes: stats.bytes,
          networkMbps: stats.elapsed ? stats.bytes * 8 / stats.elapsed / 1e6 : 0,
          estimatedSize: estimate || (fraction ? Math.round(stats.bytes / fraction) : 0),
          etaSeconds: fraction ? stats.elapsed * (1 - fraction) / fraction : 0,
        });
      },
    });
    for (const file of files) await file.close();
  } catch (error) {
    for (const file of files) await file.abort();
    throw error;
  }

  progress({ phase: "finalizing", percent: 98, ...base });
  const inputs = [];
  for (const file of files) {
    const source = await store.sourceOf(file.handle);
    if (!source.size) throw new Error("No video data was received.");
    inputs.push({ source, index: await indexSource(source) });
  }
  const output = await store.createFile(dir, "output.mp4");
  try {
    await merge(inputs, {
      write: async (bytes) => {
        if (signal.aborted) throw new Cancelled();
        await output.write(bytes);
      },
    }, { durationSeconds: plan.duration });
    await output.close();
  } catch (error) {
    await output.abort();
    throw error;
  }
  for (let i = 0; i < files.length; i++) await dir.removeEntry(`track${i}.mp4`).catch(() => {});

  const file = await output.handle.getFile();
  const blobUrl = URL.createObjectURL(file);
  outputs.set(job.jobId, blobUrl);
  return {
    blobUrl,
    size: file.size,
    filename: `${safeName(job.title)}.mp4`,
    qualityLabel: plan.info.qualityLabel || "",
    mode: plan.tracks.length > 1 ? "parallel · video + audio joined" : "parallel",
    note: plan.info.note || "",
    variantUrls: plan.variantUrls,
  };
}

async function run(job) {
  await ready;
  const controller = new AbortController();
  controllers.set(job.jobId, controller);
  const { signal } = controller;
  const progress = (data) => send(job.jobId, "progress", { progress: { ...data, url: job.url } });
  try {
    progress({ phase: "analyzing" });
    await allowHosts(job.jobId, [job.url]);
    const plan = await planJob(job, signal);
    send(job.jobId, "done", await save(job, plan, signal, progress));
  } catch (error) {
    await store.removeJob(job.jobId);
    const cancelled = error instanceof Cancelled || signal.aborted;
    send(job.jobId, "failed", { cancelled, error: cancelled ? "Cancelled." : describeError(error) });
  } finally {
    controllers.delete(job.jobId);
  }
}

async function release(jobId) {
  const url = outputs.get(jobId);
  if (url) URL.revokeObjectURL(url);
  outputs.delete(jobId);
  await store.removeJob(jobId);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== "offscreen" || sender.id !== chrome.runtime.id) return;
  if (message.type === "start") {
    run(message.job);
    sendResponse({ ok: true });
  } else if (message.type === "cancel") {
    controllers.get(message.jobId)?.abort();
    sendResponse({ ok: true });
  } else if (message.type === "release") {
    release(message.jobId).then(() => sendResponse({ ok: true }));
    return true;
  } else if (message.type === "status") {
    store.listJobs().then((stored) => sendResponse({ running: [...controllers.keys()], finished: [...outputs.keys()], stored }));
    return true;
  }
});
