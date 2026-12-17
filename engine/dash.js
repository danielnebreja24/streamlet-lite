// DASH: choose the video and audio representations of an MPD and list their pieces.
// Ported from the Streamlet native helper (assemble_dash, dash_urls), with the piece limit checked
// while the list is built, so a hostile manifest cannot make it allocate billions of entries.

import { MAX_SEGMENTS, httpUrl } from "./util.js";
import { chooseVideo, qualityInfo } from "./hls.js";

const child = (node, name) => [...(node?.children || [])].find((item) => item.localName === name) || null;
const children = (node, name) => [...(node?.children || [])].filter((item) => item.localName === name);
const int = (value, fallback = 0) => {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) ? number : fallback;
};

export function isoDuration(value) {
  const match = String(value || "").match(/^P(?:(\d+(?:\.\d+)?)D)?T?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/);
  if (!match) return 0;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part || 0));
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

function baseUrl(url, nodes) {
  let base = url;
  for (const node of nodes) {
    const element = child(node, "BaseURL");
    if (element?.textContent.trim()) base = new URL(element.textContent.trim(), base).href;
  }
  return base;
}

function expand(template, representation, number, time) {
  const values = {
    RepresentationID: representation.getAttribute("id") || "",
    Bandwidth: representation.getAttribute("bandwidth") || "",
    Number: number,
    Time: time,
  };
  return template.replace(/\$(RepresentationID|Bandwidth|Number|Time)?(?:%0(\d+)d)?\$/g, (_, name, width) => {
    if (!name) return "$"; // "$$" is a literal dollar sign
    const value = String(values[name]);
    return width ? value.padStart(Number(width), "0") : value;
  });
}

function templateFor(nodes) {
  const attrs = {};
  let timeline = null;
  for (const node of nodes) {
    const template = child(node, "SegmentTemplate");
    if (!template) continue;
    for (const { name, value } of template.attributes) attrs[name] = value;
    timeline = child(template, "SegmentTimeline") || timeline;
  }
  return { attrs, timeline };
}

function tooMany() {
  return new Error("The DASH playlist has too many pieces.");
}

// -> { init, segments } with URLs, or { wholeFile } for a representation stored as one file.
function piecesOf(root, period, adaptation, representation, manifestUrl, periodSeconds) {
  const nodes = [root, period, adaptation, representation];
  const base = baseUrl(manifestUrl, nodes);
  const { attrs, timeline } = templateFor(nodes);

  if (attrs.media) {
    const startNumber = int(attrs.startNumber, 1);
    const timescale = int(attrs.timescale, 1) || 1;
    const list = [];
    if (timeline) {
      let number = startNumber;
      let time = 0;
      const entries = children(timeline, "S");
      entries.forEach((entry, index) => {
        if (entry.hasAttribute("t")) time = int(entry.getAttribute("t"));
        const duration = int(entry.getAttribute("d"));
        if (duration <= 0) throw new Error("A DASH piece has no duration.");
        let repeat = int(entry.getAttribute("r"));
        if (repeat < 0) {
          // repeat until the next entry, or the end of the period
          const nextStart = entries[index + 1]?.hasAttribute("t") ? int(entries[index + 1].getAttribute("t")) : 0;
          const end = nextStart || (periodSeconds ? periodSeconds * timescale : 0);
          if (!end) throw new Error("This DASH stream has no end, so it cannot be saved.");
          repeat = Math.ceil((end - time) / duration) - 1;
        }
        if (list.length + repeat + 1 > MAX_SEGMENTS) throw tooMany();
        for (let i = 0; i <= repeat; i++) {
          list.push([number++, time]);
          time += duration;
        }
      });
    } else {
      const duration = int(attrs.duration);
      if (!duration || !periodSeconds) throw new Error("The DASH playlist has no piece timeline or length.");
      const count = Math.ceil((periodSeconds * timescale) / duration);
      if (!Number.isFinite(count) || count > MAX_SEGMENTS) throw tooMany();
      for (let i = 0; i < count; i++) list.push([startNumber + i, i * duration]);
    }
    const init = attrs.initialization
      ? httpUrl(expand(attrs.initialization, representation, startNumber, 0), base) : null;
    return { init, segments: list.map(([number, time]) => httpUrl(expand(attrs.media, representation, number, time), base)) };
  }

  const segmentList = [...nodes].reverse().map((node) => child(node, "SegmentList")).find(Boolean);
  if (segmentList) {
    const initNode = child(segmentList, "Initialization");
    const entries = children(segmentList, "SegmentURL");
    if (entries.length > MAX_SEGMENTS) throw tooMany();
    const media = entries.map((entry) => entry.getAttribute("media"));
    if (!media.length || media.some((item) => !item)) throw new Error("The DASH piece list is empty.");
    return {
      init: initNode?.getAttribute("sourceURL") ? httpUrl(initNode.getAttribute("sourceURL"), base) : null,
      segments: media.map((item) => httpUrl(item, base)),
    };
  }

  // SegmentBase, or just a BaseURL: the representation is one (fragmented) MP4 file.
  if (base !== manifestUrl) return { wholeFile: httpUrl(base) };
  throw new Error("This DASH playlist uses a layout that is not supported.");
}

// text: the MPD; parseXml: (text) => Document (DOMParser in the browser).
export function planDash(text, manifestUrl, preference, parseXml) {
  const doc = parseXml(text);
  const root = doc.documentElement;
  if (root?.localName !== "MPD" || doc.getElementsByTagName("parsererror").length) {
    throw new Error("The address did not return a DASH playlist.");
  }
  if (root.getAttribute("type") === "dynamic") throw new Error("This is a live stream, which cannot be saved.");
  const periods = children(root, "Period");
  const period = periods[0];
  if (!period) throw new Error("The DASH playlist has no content.");
  const totalSeconds = isoDuration(root.getAttribute("mediaPresentationDuration"));
  const periodSeconds = isoDuration(period.getAttribute("duration")) || (periods.length === 1 ? totalSeconds : 0);

  const candidates = { video: [], audio: [] };
  for (const adaptation of children(period, "AdaptationSet")) {
    const protectedSet = child(adaptation, "ContentProtection");
    for (const representation of children(adaptation, "Representation")) {
      const mime = representation.getAttribute("mimeType") || adaptation.getAttribute("mimeType") || "";
      const kind = adaptation.getAttribute("contentType") || mime.split("/")[0];
      if (kind !== "video" && kind !== "audio") continue;
      candidates[kind].push({
        bandwidth: int(representation.getAttribute("bandwidth")),
        width: int(representation.getAttribute("width") || adaptation.getAttribute("width")),
        height: int(representation.getAttribute("height") || adaptation.getAttribute("height")),
        main: children(adaptation, "Role").some((role) => role.getAttribute("value") === "main"),
        protected: Boolean(protectedSet || child(representation, "ContentProtection")),
        adaptation, representation,
      });
    }
  }
  const video = chooseVideo(candidates.video, preference);
  if (!video) throw new Error("The DASH playlist has no video.");
  if (video.protected) throw new Error("This stream is DRM-protected and cannot be saved.");
  const mainAudio = candidates.audio.filter((item) => item.main && !item.protected);
  const audioPool = mainAudio.length ? mainAudio : candidates.audio.filter((item) => !item.protected);
  const audio = audioPool.reduce((best, item) => (!best || item.bandwidth > best.bandwidth ? item : best), null);

  const tracks = [{ kind: "video", ...piecesOf(root, period, video.adaptation, video.representation, manifestUrl, periodSeconds) }];
  if (audio) tracks.push({ kind: "audio", ...piecesOf(root, period, audio.adaptation, audio.representation, manifestUrl, periodSeconds) });
  const info = qualityInfo(video, video.bandwidth + (audio?.bandwidth || 0));
  if (periods.length > 1) info.note = "only the first part of this multi-part stream was saved";
  return { tracks, info, duration: periodSeconds || totalSeconds };
}
