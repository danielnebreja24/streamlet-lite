// Small helpers shared by the engine modules.

export class Cancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.cancelled = true;
  }
}

export class HttpStatusError extends Error {
  constructor(status, retryAfter = 0) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
export const MAX_SEGMENTS = 10000;

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Cancelled());
    }, { once: true });
  });
}

export function httpUrl(raw, base) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    throw new Error(`Not a valid address: ${String(raw).slice(0, 80)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS addresses can be saved.");
  }
  return url.href;
}

// Hosts on the user's own machine or network. A page on the public internet must not be able to make
// the extension fetch these (the extension's requests are not limited by CORS).
export function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true;
  const v4mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const ip = (v4mapped ? v4mapped[1] : host).match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// The address may be fetched unless it is private and the page the video came from is public.
export function checkAllowed(url, pageUrl) {
  const host = new URL(url).hostname;
  if (!isPrivateHost(host)) return;
  let pageHost = "";
  try {
    pageHost = new URL(pageUrl).hostname;
  } catch {
    // no page: treat as public
  }
  if (pageHost && isPrivateHost(pageHost)) return;
  throw new Error("This stream points at your local network, which a public page is not allowed to reach.");
}

export function safeName(name) {
  const base = String(name || "video").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ")
    .trim().replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 120);
  return base || "video";
}

export function parseRetryAfter(value) {
  const seconds = Number.parseInt(value, 10);
  return Number.isFinite(seconds) ? Math.max(0, Math.min(10, seconds)) : 0;
}

export function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, "").padStart(32, "0").slice(-32);
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function sequenceIv(sequence) {
  const iv = new Uint8Array(16);
  let value = BigInt(sequence);
  for (let i = 15; i >= 8 && value > 0n; i--) {
    iv[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return iv;
}
