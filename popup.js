const list = document.getElementById("list");
const summary = document.getElementById("summary");
const note = document.getElementById("note");
const downloadAllButton = document.getElementById("downloadAll");
const qualitySelect = document.getElementById("streamQuality");
const connectionsSelect = document.getElementById("connections");

function formatSize(bytes) {
  if (!bytes) return "size unknown";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function formatEta(seconds) {
  if (!seconds) return "";
  if (seconds < 60) return `~${Math.ceil(seconds)} sec left`;
  if (seconds < 3600) return `~${Math.ceil(seconds / 60)} min left`;
  return `~${(seconds / 3600).toFixed(1)} hr left`;
}

function showProgress(rowState, progress) {
  if (!rowState || !progress) return;
  const { button, meta, progressTrack, progressBar, cancelButton } = rowState;
  rowState.jobId = progress.jobId || rowState.jobId;
  cancelButton.hidden = ["complete", "failed", "cancelled", "finalizing"].includes(progress.phase);
  if (progress.phase === "cancelled") {
    setResult(button, { ok: false, cancelled: true, error: "Cancelled." }, rowState.item.kind);
    return;
  }
  if (progress.phase === "complete") {
    setResult(button, { ok: true, output: progress.output, size: progress.size,
      qualityLabel: progress.qualityLabel, mode: progress.transferMode, note: progress.note },
      rowState.item.kind);
    return;
  }
  if (progress.phase === "failed") {
    setResult(button, { ok: false, error: progress.error }, rowState.item.kind);
    return;
  }
  button.classList.add("busy");
  meta.classList.remove("error");
  progressTrack.hidden = false;

  if (progress.phase === "starting" || progress.phase === "analyzing") {
    button.textContent = progress.preparing
      ? progress.preparingPercent ? `${Math.floor(progress.preparingPercent)}%` : "Preparing…"
      : "Analyzing…";
    meta.textContent = progress.fallbackSequential
      ? "The host rejected parallel requests; switching to its standard one-stream reader…"
      : progress.segmentsDownloaded
      ? `${progress.qualityLabel ? `${progress.qualityLabel} selected · ` : ""}` +
        `fetching ${progress.segmentsDownloaded}/${progress.totalSegments} pieces ` +
        `with ${progress.connections} connections` +
        `${progress.throttleReason ? ` (lowered: ${progress.throttleReason})` : ""}` +
        `${progress.networkMbps ? ` · ${progress.networkMbps.toFixed(1)} Mbps` : ""}` +
        `${progress.writtenBytes ? ` · ${formatSize(progress.writtenBytes)}` : ""}`
      : "Reading the playlist and choosing a video quality…";
    if (progress.preparingPercent) {
      progressBar.classList.remove("indeterminate");
      progressBar.style.width = `${Math.max(2, Math.min(100, progress.preparingPercent))}%`;
    } else {
      progressBar.classList.add("indeterminate");
    }
    return;
  }
  if (progress.phase === "waiting") {
    button.textContent = "Queued…";
    const details = [];
    if (progress.qualityLabel) details.push(`${progress.qualityLabel} selected`);
    if (progress.durationSeconds) details.push(`video length ${formatTime(progress.durationSeconds)}`);
    if (progress.estimatedSize) details.push(`about ${formatSize(progress.estimatedSize)}`);
    if (progress.transferMode) details.push(progress.transferMode);
    if (progress.totalSegments) {
      details.push(`${progress.segmentsDownloaded || 0}/${progress.totalSegments} pieces downloaded`);
    }
    meta.textContent = details.join(" · ");
    progressBar.classList.add("indeterminate");
    return;
  }
  if (progress.phase === "finalizing") {
    button.textContent = "Finalizing…";
    meta.textContent = `${progress.writtenBytes ? `${formatSize(progress.writtenBytes)} written · ` : ""}finishing the MP4…`;
    progressBar.classList.remove("indeterminate");
    progressBar.style.width = "100%";
    return;
  }
  if (progress.phase !== "saving") return;

  const percent = progress.percent || 0;
  button.textContent = percent ? `${Math.floor(percent)}%` : "Downloading…";
  progressBar.classList.remove("indeterminate");
  progressBar.style.width = `${Math.max(2, Math.min(100, percent))}%`;
  const details = [];
  if (progress.qualityLabel) details.push(progress.qualityLabel);
  if (progress.transferMode) details.push(progress.transferMode);
  if (progress.writtenBytes) details.push(`${formatSize(progress.writtenBytes)} written`);
  if (progress.processedSeconds && progress.durationSeconds) {
    details.push(`${formatTime(progress.processedSeconds)} / ${formatTime(progress.durationSeconds)}`);
  }
  if (progress.estimatedSize) details.push(`about ${formatSize(progress.estimatedSize)} final`);
  const downloading = progress.totalSegments && progress.segmentsDownloaded < progress.totalSegments;
  if (downloading) {  // the encode runs while the pieces are still arriving
    details.push(`${progress.segmentsDownloaded}/${progress.totalSegments} pieces downloaded` +
      `${progress.connections ? ` with ${progress.connections} connections` : ""}` +
      `${progress.throttleReason ? ` (lowered: ${progress.throttleReason})` : ""}` +
      `${progress.networkMbps ? ` · ${progress.networkMbps.toFixed(1)} Mbps` : ""}`);
  } else {
    if (progress.reader === "direct") {
      details.push(`one connection, no parallel fetch${progress.fallbackReason ? ` (${progress.fallbackReason})` : ""}`);
    } else if (progress.totalSegments) {
      details.push(`all ${progress.totalSegments} pieces downloaded`);
    }
    if (progress.speed) details.push(`${progress.speed.toFixed(1)}× speed`);
    else if (progress.networkMbps) details.push(`${progress.networkMbps.toFixed(1)} Mbps`);
  }
  if (progress.etaSeconds) details.push(formatEta(progress.etaSeconds));
  meta.textContent = details.join(" · ") || "Downloading and joining video segments…";
}

const FINISHED = ["complete", "failed", "cancelled"];
// Stream saves (an HLS/DASH playlist) end up as one MP4.
const isStreamKind = (kind) => kind === "playlist";

// untilStopped: one job id covers several sources (Download all), so a source finishing is not the end.
function watchProgress(jobId, rows, overallButton, tabId, { untilStopped = false } = {}) {
  let stopped = false;
  let sawRunning = false;
  let timer;
  const poll = async () => {
    try {
      const progress = await chrome.runtime.sendMessage({ type: "streamProgress", jobId, tabId });
      if (stopped) return; // the save finished while this answer was on its way; don't draw over the result
      // Reopening the popup must not replay an earlier save as this page's state; that would
      // disable the row and make it impossible to save the same playlist again.
      const replay = progress && !jobId && !sawRunning && FINISHED.includes(progress.phase);
      if (progress && !replay) {
        sawRunning = sawRunning || !FINISHED.includes(progress.phase);
        const rowState = rows.get(progress.url) ||
          (jobId ? [...rows.values()].find((row) => isStreamKind(row.item.kind)) : null);
        showProgress(rowState, progress);
        if (FINISHED.includes(progress.phase) && !untilStopped) {
          stopped = true;
          // The last label came from an earlier phase ("Finalizing…"); nothing else would ever clear it.
          if (overallButton && !jobId) overallButton.textContent = "Download all";
          return;
        }
        if (overallButton && (jobId || rowState)) {
          // follow whatever the job is doing now, so a label from an earlier phase or job never sticks
          const step = {
            starting: "Preparing…", analyzing: "Preparing…", waiting: "Queued…", finalizing: "Finalizing…",
          }[progress.phase];
          overallButton.textContent = progress.phase === "saving"
            ? progress.percent ? `Saving · ${Math.floor(progress.percent)}%` : "Downloading segments…"
            : step === "Preparing…" && progress.preparingPercent
            ? `Fetching · ${Math.floor(progress.preparingPercent)}%`
            : step || overallButton.textContent;
        }
      }
    } catch {
      // The final download response will surface any real error.
    }
    timer = setTimeout(poll, 500);
  };
  poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function fileName(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || new URL(url).hostname);
  } catch {
    return url;
  }
}

function setResult(button, reply, kind) {
  button.textContent = reply?.cancelled ? "Cancelled — retry" : reply?.skipped ? "In master ✓" : reply?.ok
    ? isStreamKind(kind) ? "MP4 ready ✓"
      : reply.output ? "Saved ✓" : "Started ✓"
    : "Failed — retry";
  button.disabled = Boolean(reply?.ok);
  button.title = reply?.ok ? (reply.output || "") : (reply?.error || "Download failed.");
  const meta = button.closest("li")?.querySelector(".meta");
  const progressTrack = button.closest("li")?.querySelector(".progress-track");
  const cancelButton = button.closest("li")?.querySelector(".cancel");
  if (cancelButton) cancelButton.hidden = true;
  const removeButton = button.closest("li")?.querySelector(".remove");
  if (removeButton) removeButton.hidden = Boolean(reply?.ok);
  button.classList.remove("busy");
  if (progressTrack) progressTrack.hidden = true;
  if (meta && !reply?.ok) {
    meta.textContent = reply?.cancelled ? "Cancelled." : reply?.error || "Download failed. Please retry.";
    meta.classList.toggle("error", !reply?.cancelled);
  } else if (meta && (reply?.output || reply?.skipped)) {
    meta.textContent = reply.skipped ? "Included in the saved master playlist"
      : `Saved ${reply.size ? formatSize(reply.size) : "file"} to Downloads` +
        `${reply.qualityLabel ? ` · ${reply.qualityLabel}` : ""}` +
        `${reply.mode ? ` · ${reply.mode}` : ""}` +
        `${reply.note ? ` · ${reply.note}` : ""}`;
    meta.title = reply.output || "";
    meta.classList.remove("error");
  }
}

const sameResource = (a, b) => {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin + x.pathname === y.origin + y.pathname;
  } catch {
    return a === b;
  }
};

const formatDuration = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m} min` : `${seconds} s`;
};

// A page often loads several playlists for one video: the master, its renditions and audio tracks.
// The master is the video to save (the playlist that lists the renditions, else the longest one);
// the rest get a label saying what they are, so the title is only ever on the main row.
function describeStreams(files) {
  const playlists = files.filter((item) => item.kind === "playlist");
  const byAge = (a, b) => (a.seenAt || 0) - (b.seenAt || 0);
  const main = [...playlists].sort(byAge).find((item) => item.role === "master")
    || [...playlists].sort((a, b) => (b.duration || 0) - (a.duration || 0) || byAge(a, b))[0];
  const labels = new Map();
  if (!main || playlists.length < 2) return { main, labels };
  for (const item of playlists) {
    if (item === main) continue;
    const rendition = main.renditions?.find((r) => sameResource(r.url, item.url));
    labels.set(item.url, rendition
      ? rendition.height ? `${rendition.height}p version of the main video` : "Audio or alternate track of the main video"
      : item.duration ? `Separate stream · ${formatDuration(item.duration)}` : "Separate stream");
  }
  return { main, labels };
}

function row(item, tab, streams = {}) {
  const li = document.createElement("li");
  const info = document.createElement("div");
  info.className = "info";
  const name = document.createElement("div");
  name.className = "name";
  // A playlist is called master.m3u8 or index-v1-a1.m3u8, which says nothing about the video, so
  // streams are named by the video's title (the same name the saved MP4 gets).
  const title = cleanTitle(item.title || tab.title);
  const partLabel = streams.labels?.get(item.url);
  const isMain = streams.main === item && streams.labels?.size > 0;
  name.textContent = partLabel || (isStreamKind(item.kind) && title ? title : fileName(item.url));
  name.title = item.url;
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = item.kind === "playlist"
    ? `${isMain ? "Main video · " : ""}HLS/DASH stream · ${fileName(item.url)}${item.duration ? ` · ${formatDuration(item.duration)}` : ""} · ${item.observedBytes
      ? `${formatSize(item.observedBytes)} observed during playback; not the total size`
      : "final size will be estimated while saving"}`
    : `${item.kind} · ${item.type || "unknown type"} · ${formatSize(item.size)}`;
  const progressTrack = document.createElement("div");
  progressTrack.className = "progress-track";
  progressTrack.hidden = true;
  const progressBar = document.createElement("div");
  progressBar.className = "progress-bar";
  progressTrack.append(progressBar);
  info.append(name, meta, progressTrack);
  li.append(info);

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = isStreamKind(item.kind) ? "Save MP4" : "Download";
  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "cancel";
  cancelButton.textContent = "Cancel";
  cancelButton.title = "Stop this download and delete what was saved so far";
  cancelButton.hidden = true;
  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.className = "remove";
  removeButton.textContent = "Remove";
  removeButton.title = "Take this off the list";
  removeButton.hidden = true;
  const rowState = { element: li, button, meta, progressTrack, progressBar, cancelButton, item };
  removeButton.addEventListener("click", () => {
    removeButton.disabled = true;
    // A row in the "other pages" list only forgets its job; a row of this page also leaves the page's list.
    chrome.runtime.sendMessage(rowState.isJob
      ? { type: "forgetJob", jobId: rowState.jobId }
      : { type: "remove", tabId: tab.id, url: item.url, jobId: rowState.jobId }).catch(() => {});
    li.remove();
    rowState.removed?.();
  });
  cancelButton.addEventListener("click", () => {
    cancelButton.disabled = true;
    cancelButton.textContent = "Cancelling…";
    chrome.runtime.sendMessage({ type: "cancel", jobId: rowState.jobId, tabId: tab.id });
  });
  button.addEventListener("click", async () => {
    button.disabled = true;
    removeButton.hidden = true;
    button.textContent = isStreamKind(item.kind) ? "Joining…" : "Starting…";
    meta.classList.remove("error");
    const jobId = crypto.randomUUID();
    rowState.jobId = jobId;
    cancelButton.disabled = false;
    cancelButton.textContent = "Cancel";
    const stopProgress = watchProgress(jobId, new Map([[item.url, rowState]]), null, tab.id);
    try {
      const reply = await chrome.runtime.sendMessage({
        type: "download", url: item.url, mediaType: item.type, kind: item.kind,
        title: item.title || tab.title, referer: item.referer || tab.url,
        headers: item.headers, jobId, tabId: tab.id, streamQuality: qualitySelect.value,
        connections: connectionsSelect.value,
      });
      stopProgress();
      setResult(button, reply, item.kind);
    } catch (err) {
      stopProgress();
      setResult(button, { ok: false, error: String(err?.message || err) }, item.kind);
    }
  });
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(button, cancelButton, removeButton);
  li.append(actions);
  return rowState;
}

// Saves keep running after the tab moves to another page, so they are listed here whatever the
// current page is. A job already shown by one of this page's own rows is left to that row.
const jobsSection = document.getElementById("jobs");
const jobList = document.getElementById("jobList");

function watchJobs(tab, pageRows) {
  const jobRows = new Map();
  const poll = async () => {
    try {
      const { jobs } = await chrome.runtime.sendMessage({ type: "jobs", tabId: tab.id });
      // A job already shown by one of this page's own rows is left to that row.
      const shown = jobs.filter((job) => pageRows.get(job.url)?.jobId !== job.jobId);
      const ids = new Set(shown.map((job) => job.jobId));
      for (const [jobId, rowState] of jobRows) {
        if (!ids.has(jobId)) {
          rowState.element.remove();
          jobRows.delete(jobId);
        }
      }
      for (const job of shown) {
        let rowState = jobRows.get(job.jobId);
        if (!rowState) {
          rowState = row({ url: job.url, kind: "playlist", title: job.title }, tab);
          rowState.jobId = job.jobId;
          rowState.isJob = true;
          rowState.button.hidden = true;
          rowState.element.querySelector(".name").textContent = job.title || fileName(job.url);
          jobRows.set(job.jobId, rowState);
          jobList.append(rowState.element);
        }
        showProgress(rowState, job.progress);
      }
      jobsSection.hidden = !jobRows.size;
    } catch {
      // The next poll will try again.
    }
    setTimeout(poll, 1000);
  };
  poll();
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const worker = await chrome.runtime.sendMessage({ type: "build" }).catch(() => null);
  if (worker?.build !== STREAMLET_BUILD) {
    summary.textContent = "Streamlet Lite was updated. Open the extensions page, click Reload on Streamlet Lite, then reopen this popup.";
    return;
  }
  const { items } = await chrome.runtime.sendMessage({ type: "list", tabId: tab.id });

  const files = items.filter((item) => item.kind !== "segment");
  files.sort((a, b) => (b.size || 0) - (a.size || 0));
  const streams = describeStreams(files);
  if (streams.labels.size) files.sort((a, b) => (b === streams.main) - (a === streams.main));

  const describe = () => (files.length
    ? `${files.length} video or audio source${files.length === 1 ? "" : "s"} found on this page`
    : "No downloadable video or audio sources found.");
  summary.textContent = describe();
  const rows = new Map();
  files.forEach((item) => {
    const rowState = row(item, tab, streams);
    const { element } = rowState;
    rows.set(item.url, rowState);
    rowState.removed = () => {
      rows.delete(item.url);
      files.splice(files.indexOf(item), 1);
      summary.textContent = describe();
      if (!files.length) downloadAllButton.hidden = true;
    };
    list.append(element);
  });
  if (files.some((item) => isStreamKind(item.kind))) {
    watchProgress(null, rows, downloadAllButton, tab.id);
  }
  watchJobs(tab, rows);

  if (files.length) {
    downloadAllButton.hidden = false;
    downloadAllButton.addEventListener("click", async () => {
      downloadAllButton.disabled = true;
      downloadAllButton.classList.add("busy");
      downloadAllButton.textContent = `Saving ${files.length} sources…`;
      rows.forEach(({ button }) => {
        button.disabled = true;
        button.textContent = "Starting…";
      });
      const jobId = crypto.randomUUID();
      rows.forEach((rowState) => { rowState.jobId = jobId; });
      const stopProgress = watchProgress(jobId, rows, downloadAllButton, tab.id, { untilStopped: true });
      let reply;
      try {
        reply = await chrome.runtime.sendMessage({
          type: "downloadAll", tabId: tab.id, title: tab.title, referer: tab.url, jobId,
          streamQuality: qualitySelect.value, connections: connectionsSelect.value,
        });
      } catch (err) {
        reply = { error: String(err?.message || err) };
      }
      stopProgress();
      downloadAllButton.classList.remove("busy");
      if (!reply?.results) {
        downloadAllButton.disabled = false;
        downloadAllButton.textContent = "Download all";
        rows.forEach(({ button }, url) => setResult(button, { ok: false, error: reply?.error },
          files.find((item) => item.url === url)?.kind));
        return;
      }
      const kinds = new Map(files.map((item) => [item.url, item.kind]));
      reply.results.forEach((result) => {
        const rowState = rows.get(result.url);
        if (rowState) setResult(rowState.button, result, kinds.get(result.url));
      });
      const started = reply.results.filter((result) => result.ok).length;
      downloadAllButton.textContent = `${started}/${reply.results.length} processed`;
      if (started !== reply.results.length) {
        note.textContent = `${reply.results.length - started} source(s) failed. See the errors below each source.`;
        note.hidden = false;
      }
    });
  }

  const hints = [];
  if (!files.length) {
    hints.push("Press play on the video, then reopen this popup — files are detected as they load.");
  }
  if (hints.length) {
    note.textContent = hints.join(" ");
    note.hidden = false;
  }
}

async function initSettings() {
  const saved = await chrome.storage.local.get({ streamQuality: "1080", connections: "auto" });
  qualitySelect.value = saved.streamQuality;
  connectionsSelect.value = saved.connections;
  qualitySelect.addEventListener("change", () => {
    chrome.storage.local.set({ streamQuality: qualitySelect.value });
  });
  connectionsSelect.addEventListener("change", () => {
    chrome.storage.local.set({ connections: connectionsSelect.value });
  });
}

init();
initSettings();
