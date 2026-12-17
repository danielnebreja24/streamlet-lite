// HLS: pick the rendition from a master playlist, then turn a media playlist into a list of pieces.
// Ported from the Streamlet native helper (select_hls_sources, plan_hls_playlist).

import { MAX_SEGMENTS, hexToBytes, httpUrl, sequenceIv } from "./util.js";

export const QUALITY_PREFERENCES = new Set(["best", "2160", "1440", "1080", "720", "480", "smallest"]);
const HEIGHT_CAPS = { 2160: 2160, 1440: 1440, 1080: 1080, 720: 720, 480: 480 };

export function normalizeQuality(value) {
  const quality = String(value || "best").toLowerCase();
  return QUALITY_PREFERENCES.has(quality) ? quality : "best";
}

// Choose a rendition without upscaling: the highest at or below the cap, else the lowest above it.
export function chooseVideo(candidates, preference) {
  if (!candidates.length) return null;
  const quality = normalizeQuality(preference);
  const rank = (a, b) => (a.height || 0) - (b.height || 0) || (a.bandwidth || 0) - (b.bandwidth || 0);
  const max = (list) => list.reduce((best, item) => (rank(item, best) > 0 ? item : best));
  const min = (list) => list.reduce((best, item) => (rank(item, best) < 0 ? item : best));
  if (quality === "best") return max(candidates);
  if (quality === "smallest") {
    const withHeight = candidates.filter((item) => item.height > 0);
    return min(withHeight.length ? withHeight : candidates);
  }
  const cap = HEIGHT_CAPS[quality];
  const atOrBelow = candidates.filter((item) => item.height > 0 && item.height <= cap);
  if (atOrBelow.length) return max(atOrBelow);
  const withHeight = candidates.filter((item) => item.height > 0);
  return withHeight.length ? min(withHeight) : max(candidates);
}

export function qualityInfo(candidate, totalBandwidth) {
  if (!candidate) return {};
  const height = candidate.height || 0;
  const bandwidth = totalBandwidth ?? candidate.bandwidth ?? 0;
  const parts = [];
  if (height) parts.push(`${height}p`);
  if (bandwidth) parts.push(`${(bandwidth / 1e6).toFixed(1)} Mbps`);
  return { qualityLabel: parts.join(" · "), selectedHeight: height, selectedBandwidth: bandwidth };
}

export function parseAttributes(value) {
  const attributes = {};
  const pattern = /(?:^|,)\s*([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/g;
  for (const match of value.matchAll(pattern)) {
    const raw = match[2].trim();
    // A duplicated attribute is malformed; keep the first, like the rewrite step would.
    if (match[1] in attributes) continue;
    attributes[match[1]] = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  }
  return attributes;
}

const tagValue = (line) => line.slice(line.indexOf(":") + 1);

export function isMasterPlaylist(text) {
  return text.includes("#EXT-X-STREAM-INF");
}

// Master playlist -> chosen video rendition, its audio rendition (if separate) and every rendition URL.
export function parseMaster(text, baseUrl, preference) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const audioGroups = new Map();
  const variants = [];
  lines.forEach((line, index) => {
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(tagValue(line));
      if (attrs.TYPE === "AUDIO" && attrs["GROUP-ID"] && attrs.URI) {
        if (!audioGroups.has(attrs["GROUP-ID"])) audioGroups.set(attrs["GROUP-ID"], []);
        audioGroups.get(attrs["GROUP-ID"]).push(attrs);
      }
      return;
    }
    if (!line.startsWith("#EXT-X-STREAM-INF:")) return;
    const attrs = parseAttributes(tagValue(line));
    const uri = lines.slice(index + 1).find((candidate) => !candidate.startsWith("#"));
    if (!uri) return;
    const resolution = (attrs.RESOLUTION || "").match(/^(\d+)x(\d+)$/);
    variants.push({
      url: httpUrl(uri, baseUrl),
      width: resolution ? Number(resolution[1]) : 0,
      height: resolution ? Number(resolution[2]) : 0,
      bandwidth: Number(attrs["AVERAGE-BANDWIDTH"] || attrs.BANDWIDTH) || 0,
      audioGroup: attrs.AUDIO || "",
      codecs: attrs.CODECS || "",
    });
  });
  // Audio-only renditions (no video codec) are never the "video".
  const withVideo = variants.filter((variant) => !/^mp4a[^,]*$/i.test(variant.codecs));
  const selected = chooseVideo(withVideo.length ? withVideo : variants, preference);
  if (!selected) throw new Error("The master playlist lists no renditions.");
  let audioUrl = null;
  const options = audioGroups.get(selected.audioGroup) || [];
  if (options.length) {
    const score = (item) => (item.DEFAULT === "YES" ? 2 : 0) + (item.AUTOSELECT === "YES" ? 1 : 0);
    const audio = options.reduce((best, item) => (score(item) > score(best) ? item : best));
    audioUrl = httpUrl(audio.URI, baseUrl);
  }
  const variantUrls = [...variants.map((variant) => variant.url),
    ...[...audioGroups.values()].flat().map((option) => httpUrl(option.URI, baseUrl))];
  return { videoUrl: selected.url, audioUrl, info: qualityInfo(selected), variantUrls };
}

// Media playlist -> { init, segments, duration }. Each piece is { url, range, key } where
// range = [start, endInclusive] or null and key = { uri, iv } for AES-128 or null.
export function parseMedia(text, baseUrl) {
  if (!text.includes("#EXTM3U")) throw new Error("The address did not return an HLS playlist.");
  if (!text.includes("#EXT-X-ENDLIST")) {
    throw new Error("This is a live stream (the playlist has no end), which cannot be saved.");
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let sequence = 0;
  let key = null; // { method, uri, iv }
  let init = null;
  let pendingRange = null;
  let duration = 0;
  let pendingDuration = 0;
  const rangeEnds = new Map(); // url -> end (exclusive) of its previous sub-range
  const segments = [];

  const byteRange = (spec, url) => {
    const [lengthText, offsetText] = spec.split("@");
    const length = Number(lengthText);
    const start = offsetText !== undefined ? Number(offsetText) : rangeEnds.get(url) ?? 0;
    if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(start)) throw new Error("Bad byte range.");
    rangeEnds.set(url, start + length);
    return [start, start + length - 1];
  };
  const keyFor = (segmentSequence) => (key ? {
    uri: key.uri,
    iv: key.iv ? hexToBytes(key.iv) : sequenceIv(segmentSequence),
  } : null);

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      sequence = Number(tagValue(line)) || 0;
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(tagValue(line));
      const method = attrs.METHOD || "NONE";
      if (method === "NONE") {
        key = null;
      } else if (method === "AES-128" && (!attrs.KEYFORMAT || attrs.KEYFORMAT === "identity") && attrs.URI) {
        key = { uri: httpUrl(attrs.URI, baseUrl), iv: attrs.IV || "" };
      } else {
        throw new Error("This stream is DRM-protected and cannot be saved.");
      }
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(tagValue(line));
      if (!attrs.URI) continue;
      const url = httpUrl(attrs.URI, baseUrl);
      const range = attrs.BYTERANGE ? byteRange(attrs.BYTERANGE, url) : null;
      const next = { url, range, key: key ? { uri: key.uri, iv: key.iv ? hexToBytes(key.iv) : sequenceIv(sequence + segments.length) } : null };
      if (init && (init.url !== next.url || String(init.range) !== String(next.range))) {
        throw new Error("This stream switches format part-way through, which is not supported yet.");
      }
      init = init || next;
    } else if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number.parseFloat(tagValue(line)) || 0;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = tagValue(line).trim();
    } else if (!line.startsWith("#")) {
      const url = httpUrl(line, baseUrl);
      const range = pendingRange ? byteRange(pendingRange, url) : null;
      pendingRange = null;
      segments.push({ url, range, key: keyFor(sequence + segments.length) });
      duration += pendingDuration;
      pendingDuration = 0;
      if (segments.length > MAX_SEGMENTS) throw new Error("The playlist has too many pieces.");
    }
  }
  if (!segments.length) throw new Error("The playlist has no video pieces.");
  return { init, segments, duration };
}
