// Fake browser environment for the offscreen save engine (offscreen.js): chrome.runtime messaging, an
// in-memory origin private file system, a fetch() served from a route table, a fake mux.js transmuxer,
// DOMParser (linkedom) and blob URLs. Install it, then import offscreen.js once per test process and drive
// every scenario through its message listener.
import { DOMParser } from "linkedom";
import { box } from "../../engine/mp4.js";

export const EXT_ID = "streamlet-test-extension";

// --- synthetic fragmented MP4 ----------------------------------------------------------------------

const u32 = (value) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
const ascii = (text) => [...text].map((c) => c.charCodeAt(0));

function fullBox(type, version, fields, size) {
  const payload = new Uint8Array(size);
  payload[0] = version;
  for (const [offset, bytes] of fields) payload.set(bytes, offset);
  return box(type, payload);
}

// ftyp + moov (one track with the given id, handler and timescale, with mvex/trex): a fragmented MP4 init.
export function initSegment({ trackId = 1, handler = "vide", timescale = 1000 } = {}) {
  const ftyp = box("ftyp", new Uint8Array([...ascii("isom"), 0, 0, 2, 0, ...ascii("isomiso6")]));
  const mvhd = fullBox("mvhd", 0, [[12, u32(1000)], [96, u32(trackId + 1)]], 100);
  const tkhd = fullBox("tkhd", 0, [[12, u32(trackId)]], 84);
  const mdhd = fullBox("mdhd", 0, [[12, u32(timescale)]], 24);
  const hdlr = fullBox("hdlr", 0, [[8, ascii(handler)]], 25);
  const trak = box("trak", tkhd, box("mdia", mdhd, hdlr));
  const trex = fullBox("trex", 0, [[4, u32(trackId)], [8, u32(1)]], 24);
  return concat(ftyp, box("moov", mvhd, trak, box("mvex", trex)));
}

// moof (mfhd, traf with tfhd + 64-bit tfdt) + mdat: one fragment of a track.
export function fragment({ trackId = 1, sequence = 1, time = 0, payload = 16, fill = 0xab } = {}) {
  const mfhd = fullBox("mfhd", 0, [[4, u32(sequence)]], 8);
  const tfhd = fullBox("tfhd", 0, [[1, [0x02, 0, 0]], [4, u32(trackId)]], 8);
  const tfdt = fullBox("tfdt", 1, [[8, u32(time)]], 12);
  const moof = box("moof", mfhd, box("traf", tfhd, tfdt));
  return concat(moof, box("mdat", new Uint8Array(payload).fill(fill)));
}

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

// Top-level boxes of an MP4 file: [{ type, start, size }], plus the trak count inside moov.
export function topLevel(bytes) {
  const out = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let p = 0; p + 8 <= bytes.length;) {
    const size = view.getUint32(p);
    out.push({ type: String.fromCharCode(...bytes.subarray(p + 4, p + 8)), start: p, size });
    if (size < 8) break;
    p += size;
  }
  return out;
}

export function trakCount(bytes) {
  const moov = topLevel(bytes).find((item) => item.type === "moov");
  return topLevel(bytes.subarray(moov.start + 8, moov.start + moov.size)).filter((item) => item.type === "trak").length;
}

// A piece the fake transmuxer understands. kind "ts" (MPEG-TS sync bytes) or "adts" (packed audio).
// mode: "full" = init + data, "init" = init only, "data" = data only, "none" = neither.
const MODES = ["full", "init", "data", "none"];
export function tsPiece({ mode = "full", time = 0, kind = "ts" } = {}) {
  const bytes = new Uint8Array(200);
  if (kind === "ts") {
    bytes[0] = 0x47;
    bytes[188] = 0x47;
  } else {
    bytes[0] = 0xff;
    bytes[1] = 0xf1;
  }
  bytes[5] = MODES.indexOf(mode);
  new DataView(bytes.buffer).setUint32(6, time);
  return bytes;
}

// Stands in for muxjs.mp4.Transmuxer: every push()+flush() emits one "data" event built from the piece.
export class FakeTransmuxer {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.handlers = [];
    this.pending = [];
    FakeTransmuxer.instances.push(this);
  }

  on(event, handler) {
    if (event === "data") this.handlers.push(handler);
  }

  push(bytes) {
    this.pending.push(bytes);
  }

  flush() {
    for (const bytes of this.pending.splice(0)) {
      const mode = MODES[bytes[5]];
      const time = new DataView(bytes.buffer, bytes.byteOffset).getUint32(6);
      const segment = {};
      if (mode === "full" || mode === "init") segment.initSegment = initSegment({ trackId: 1 });
      if (mode === "full" || mode === "data") segment.data = fragment({ trackId: 1, time });
      if (mode === "none") segment.data = new Uint8Array(0);
      for (const handler of this.handlers) handler(segment);
    }
  }
}

// --- origin private file system ---------------------------------------------------------------------

const notFound = (name) => new DOMException(`${name} not found`, "NotFoundError");

class FakeFile {
  constructor(name, env) {
    this.kind = "file";
    this.name = name;
    this.env = env;
    this.data = new Uint8Array(0);
  }

  async createWritable() {
    const chunks = [];
    const env = this.env;
    const self = this;
    const writable = {
      closed: false,
      aborted: false,
      async write(data) {
        env.opfs.writes.push({ name: self.name, length: data.length });
        const fault = env.opfs.writeFault?.(self.name, data);
        if (fault) throw fault;
        chunks.push(new Uint8Array(data));
      },
      async close() {
        writable.closed = true;
        self.data = concat(...chunks);
      },
      async abort() {
        writable.aborted = true;
        env.opfs.aborted.push(self.name);
        if (env.opfs.abortFault) throw env.opfs.abortFault;
      },
    };
    return writable;
  }

  async getFile() {
    return new File([this.data], this.name);
  }
}

class FakeDir {
  constructor(name, env) {
    this.kind = "directory";
    this.name = name;
    this.env = env;
    this.children = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    const fault = this.env.opfs.dirFault?.(name);
    if (fault !== undefined) throw fault;
    let entry = this.children.get(name);
    if (!entry) {
      if (!create) throw notFound(name);
      entry = new FakeDir(name, this.env);
      this.children.set(name, entry);
    }
    return entry;
  }

  async getFileHandle(name, { create = false } = {}) {
    let entry = this.children.get(name);
    if (!entry) {
      if (!create) throw notFound(name);
      entry = new FakeFile(name, this.env);
      this.children.set(name, entry);
    }
    return entry;
  }

  async removeEntry(name) {
    const fault = this.env.opfs.removeFault?.(name);
    if (fault) throw fault;
    if (!this.children.delete(name)) throw notFound(name);
  }

  async *keys() {
    for (const name of [...this.children.keys()]) yield name;
  }

  async *entries() {
    for (const entry of [...this.children]) yield entry;
  }
}

// --- the environment ---------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function installEnv() {
  const env = {
    messages: [], // everything offscreen.js sent with chrome.runtime.sendMessage
    requests: [], // every fetch: { url, range }
    routes: new Map(), // url -> (request) => Response | Promise<Response>, or a route object
    onSend: null, // (message) => void, called synchronously inside sendMessage
    rejectSend: null, // (message) => boolean: make sendMessage reject
    reply: null, // (message) => the background's reply; defaults to { ok: true }
    quota: 1e12,
    usage: 0,
    blobUrls: { created: [], revoked: [] },
    opfs: { writes: [], aborted: [], writeFault: null, abortFault: null, dirFault: null, removeFault: null },
    listeners: [],
  };
  env.root = new FakeDir("", env);

  const listeners = env.listeners;
  globalThis.chrome = {
    runtime: {
      id: EXT_ID,
      onMessage: { addListener: (listener) => listeners.push(listener) },
      sendMessage(message) {
        env.messages.push(message);
        env.onSend?.(message);
        if (env.rejectSend?.(message)) return Promise.reject(new Error("Receiving end does not exist."));
        return Promise.resolve(env.reply ? env.reply(message) : { ok: true });
      },
    },
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      storage: {
        getDirectory: async () => env.root,
        estimate: async () => ({ quota: env.quota, usage: env.usage }),
      },
    },
  });

  globalThis.muxjs = { mp4: { Transmuxer: FakeTransmuxer } };
  globalThis.DOMParser = DOMParser;

  const createObjectURL = URL.createObjectURL.bind(URL);
  const revokeObjectURL = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const url = createObjectURL(blob);
    env.blobUrls.created.push({ url, blob });
    return url;
  };
  URL.revokeObjectURL = (url) => {
    env.blobUrls.revoked.push(url);
    revokeObjectURL(url);
  };

  globalThis.fetch = async (url, init = {}) => {
    const rangeHeader = init.headers?.Range;
    const range = rangeHeader ? rangeHeader.slice(6).split("-").map(Number) : null;
    const request = { url, range, signal: init.signal };
    env.requests.push(request);
    if (init.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const route = env.routes.get(url);
    if (!route) return new Response("not found", { status: 404 });
    if (typeof route === "function") return route(request);
    if (route.delay) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, route.delay);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }, { once: true });
      });
    }
    if (route.networkError) throw new TypeError("Failed to fetch");
    const body = typeof route.body === "string" ? new TextEncoder().encode(route.body) : route.body;
    if (range && route.ranges !== false) {
      const slice = body.subarray(range[0], range[1] + 1);
      return new Response(slice, {
        status: 206,
        headers: { "content-range": `bytes ${range[0]}-${range[0] + slice.length - 1}/${route.reportedSize ?? body.length}` },
      });
    }
    return new Response(body, { status: route.status ?? 200, headers: route.headers || {} });
  };

  // Serve a body (string or bytes) at url. options: status, headers, ranges (false = ignore Range),
  // reportedSize (fake total in Content-Range), delay (ms, abortable), networkError.
  env.serve = (url, body = "", options = {}) => {
    env.routes.set(url, { body, ...options });
  };

  // Deliver a message to offscreen.js's listener the way chrome.runtime does.
  // Resolves with { returned, response } once sendResponse is called (or right away if it never is).
  env.dispatch = (message, sender = { id: EXT_ID }) => new Promise((resolve) => {
    let returned;
    let responded = false;
    const sendResponse = (response) => {
      responded = true;
      resolve({ returned, response });
    };
    for (const listener of listeners) returned = listener(message, sender, sendResponse);
    if (returned !== true && !responded) resolve({ returned, response: undefined });
  });

  // Start a job and resolve with { final, events } once it reports done or failed.
  env.run = async (job) => {
    const from = env.messages.length;
    const ack = await env.dispatch({ target: "offscreen", type: "start", job });
    for (;;) {
      const events = env.messages.slice(from).filter((m) => m.jobId === job.jobId);
      const final = events.find((m) => m.type === "engine" && (m.event === "done" || m.event === "failed"));
      if (final) {
        await sleep(0);
        return { ack, final, events, progress: events.filter((m) => m.event === "progress").map((m) => m.progress) };
      }
      await sleep(1);
    }
  };

  env.jobsDir = () => env.root.children.get("streamlet-jobs");

  // Reset per-test knobs.
  env.reset = () => {
    env.routes.clear();
    env.onSend = null;
    env.rejectSend = null;
    env.quota = 1e12;
    env.usage = 0;
    env.opfs.writeFault = null;
    env.opfs.abortFault = null;
    env.opfs.dirFault = null;
    env.opfs.removeFault = null;
    env.opfs.writes.length = 0;
    env.requests.length = 0;
    env.opfs.aborted.length = 0;
    FakeTransmuxer.instances.length = 0;
  };

  return env;
}

// Install the environment, then load the engine (once per process).
export async function loadEngine() {
  const env = installEnv();
  await import("../../offscreen.js");
  return env;
}

// Read a finished output (blob URL) as bytes.
export async function blobBytes(env, blobUrl) {
  const { blob } = env.blobUrls.created.find((item) => item.url === blobUrl);
  return new Uint8Array(await blob.arrayBuffer());
}
