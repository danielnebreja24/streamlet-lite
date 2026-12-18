// An in-memory stand-in for the chrome.* APIs that background.js uses, plus a setup() that loads the
// worker into a fresh VM context with it. Everything that crosses the VM boundary is structuredClone'd so
// tests compare plain host-realm objects.
import vm from "node:vm";
import { loadScript } from "./load-script.mjs";

export const EXT_ID = "ext-id";
export const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
export const NO_RESPONSE = Symbol("no response");

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

export function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn, ...args) {
      listeners.push({ fn, args: clone(args) });
    },
    // Calls every listener and resolves with what they returned (awaited, so async listeners finish).
    fire(...args) {
      return Promise.all(listeners.map(({ fn }) => fn(...args)));
    },
  };
}

function createStorageArea(initial, onChanged, areaName) {
  const data = new Map(Object.entries(clone(initial || {})));
  const area = {
    data,
    async get(keys) {
      if (keys == null) return clone(Object.fromEntries(data));
      if (typeof keys === "string") keys = [keys];
      const out = {};
      if (Array.isArray(keys)) {
        for (const k of keys) if (data.has(k)) out[k] = clone(data.get(k));
        return out;
      }
      for (const [k, fallback] of Object.entries(keys)) out[k] = data.has(k) ? clone(data.get(k)) : clone(fallback);
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data.get(k)), newValue: clone(v) };
        data.set(k, clone(v));
      }
      onChanged.fire(changes, areaName);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) data.delete(k);
    },
    // Test conveniences (synchronous).
    peek: (k) => clone(data.get(k)),
    put: (k, v) => data.set(k, clone(v)),
  };
  return area;
}

export function createChrome({ session, local } = {}) {
  const calls = {
    badgeText: [], badgeColor: [], downloads: [], notifications: [], offscreen: [], createDocument: [],
    dnr: [],
  };
  const env = {
    calls,
    offscreenOpen: false,
    // Reply of the offscreen document to chrome.runtime.sendMessage; tests replace it.
    offscreenHandler: async () => ({ ok: true }),
    nextDownloadId: 1,
    downloadItems: new Map(), // id -> DownloadItem returned by downloads.search
    downloadError: null, // when set, downloads.download rejects with it
    sessionRules: new Map(),
  };
  const storageOnChanged = createEvent();
  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (path) => `${EXT_ORIGIN}${path}`,
      onMessage: createEvent(),
      async getContexts({ contextTypes }) {
        return contextTypes.includes("OFFSCREEN_DOCUMENT") && env.offscreenOpen
          ? [{ contextType: "OFFSCREEN_DOCUMENT", documentUrl: `${EXT_ORIGIN}offscreen.html` }] : [];
      },
      async sendMessage(message) {
        calls.offscreen.push(clone(message));
        return clone(await env.offscreenHandler(clone(message)));
      },
    },
    storage: {
      onChanged: storageOnChanged,
      session: createStorageArea(session, storageOnChanged, "session"),
      local: createStorageArea(local, storageOnChanged, "local"),
    },
    webRequest: {
      onBeforeSendHeaders: createEvent(),
      onHeadersReceived: createEvent(),
      onCompleted: createEvent(),
      onErrorOccurred: createEvent(),
      onBeforeRequest: createEvent(),
    },
    tabs: { onRemoved: createEvent() },
    action: {
      async setBadgeText(details) {
        calls.badgeText.push(clone(details));
      },
      async setBadgeBackgroundColor(details) {
        calls.badgeColor.push(clone(details));
      },
    },
    downloads: {
      onChanged: createEvent(),
      async download(options) {
        calls.downloads.push(clone(options));
        if (env.downloadError) throw env.downloadError;
        return env.nextDownloadId++;
      },
      async search({ id }) {
        return env.downloadItems.has(id) ? [clone(env.downloadItems.get(id))] : [];
      },
    },
    declarativeNetRequest: {
      async updateSessionRules({ removeRuleIds = [], addRules = [] }) {
        calls.dnr.push(clone({ removeRuleIds, addRules }));
        for (const id of removeRuleIds) env.sessionRules.delete(id);
        for (const rule of addRules) env.sessionRules.set(rule.id, clone(rule));
      },
      async getSessionRules() {
        return [...env.sessionRules.values()].map(clone);
      },
    },
    offscreen: {
      async createDocument(options) {
        calls.createDocument.push(clone(options));
        await null;
        env.offscreenOpen = true;
      },
    },
    notifications: {
      create(id, options) {
        calls.notifications.push(clone({ id, ...options }));
      },
    },
  };
  return { chrome, env };
}

export const senders = {
  popup: { id: EXT_ID, url: `${EXT_ORIGIN}popup.html` },
  popupInTab: { id: EXT_ID, url: `${EXT_ORIGIN}popup.html`, tab: { id: 99 } },
  engine: { id: EXT_ID, url: `${EXT_ORIGIN}offscreen.html` },
  page: (tabId = 7, url = "https://site.example/watch") => ({ id: EXT_ID, url, tab: { id: tabId } }),
  foreign: { id: "other-extension", url: "chrome-extension://other-extension/popup.html" },
};

// Lets queued promise chains and zero-delay timers run.
export async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

export async function waitFor(check, what = "condition") {
  for (let i = 0; i < 500; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// Loads background.js with a fresh fake chrome. Timers run with no delay (the worker only waits for
// retries and the 4 s probe timeout); Date.now() and crypto.randomUUID() are controlled by the test.
export function setup({ session, local, fetch, now = 1_000_000 } = {}) {
  const { chrome, env } = createChrome({ session, local });
  const clock = { now };
  let uuid = 0;
  const timers = [];
  const ctx = loadScript("background.js", {
    chrome,
    fetch: fetch || (async () => {
      throw new Error("network disabled in tests");
    }),
    Date: { now: () => clock.now },
    crypto: { randomUUID: () => `uuid-${++uuid}` },
    setTimeout: (fn, ms) => {
      timers.push(ms);
      return setTimeout(fn, 0);
    },
  });
  const listener = chrome.runtime.onMessage.listeners[0].fn;

  // Sends a runtime message the way Chrome does: resolves with the sendResponse() value, or with
  // NO_RESPONSE when the listener neither answered nor returned true.
  function send(message, sender = senders.popup) {
    return new Promise((resolve) => {
      let answered = false;
      const keepOpen = listener(message, sender, (response) => {
        answered = true;
        // Chrome serializes replies as JSON: undefined properties disappear.
        resolve(response === undefined ? undefined : JSON.parse(JSON.stringify(response)));
      });
      if (keepOpen !== true && !answered) resolve(NO_RESPONSE);
    });
  }

  const session$ = chrome.storage.session;
  // Reads a top-level const/let binding (not exposed as a property of the context).
  const evaluate = (code) => vm.runInContext(code, ctx);
  return { ctx, chrome, env, clock, timers, send, evaluate, session: session$, local: chrome.storage.local };
}

export function headersReceived(overrides = {}) {
  return {
    requestId: "r1", tabId: 7, method: "GET", statusCode: 200, url: "https://cdn.example/v.mp4",
    initiator: "https://site.example", responseHeaders: [], ...overrides,
  };
}

export const plain = (value) => JSON.parse(JSON.stringify(value));
