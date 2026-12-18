import test from "node:test";
import assert from "node:assert/strict";
import { Gate, fetchBytes, fetchText, runJobs } from "../../engine/net.js";
import { Cancelled, HttpStatusError } from "../../engine/util.js";

const PAGE = "https://page.example/watch";
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

// A fetch Response look-alike whose url, body and failures the test controls.
function reply({ status = 200, body = new Uint8Array(0), headers = {}, url = "", cancelFails = false,
  arrayBuffer } = {}) {
  const cancelled = { value: false };
  return {
    cancelled,
    status,
    url,
    headers: new Headers(headers),
    body: body === null ? null : {
      cancel: () => {
        cancelled.value = true;
        return cancelFails ? Promise.reject(new Error("cancel failed")) : Promise.resolve();
      },
    },
    arrayBuffer: arrayBuffer || (async () => new Uint8Array(body).buffer),
  };
}

// Stubs globalThis.fetch for one test. handler(url, init, callIndex) returns a reply or throws.
function stubFetch(t, handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length - 1);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return calls;
}

// Makes every sleep() instant while recording the delay that was asked for.
function instantTimers(t, onFire) {
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(() => {
      fn(...args);
      onFire?.(ms);
    }, 0);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  return delays;
}

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const timeoutError = () => new DOMException("The operation timed out.", "TimeoutError");

// --- Gate -----------------------------------------------------------------------------------------

test("Gate: automatic mode starts at 8 and doubles while ramping, up to 24", () => {
  const gate = new Gate();
  assert.equal(gate.fixed, false);
  assert.equal(gate.limit, 8);
  for (let i = 0; i < 7; i++) gate.succeeded();
  assert.equal(gate.limit, 8);
  gate.succeeded();
  assert.equal(gate.limit, 16);
  assert.equal(gate.successes, 0);
  for (let i = 0; i < 16; i++) gate.succeeded();
  assert.equal(gate.limit, 24);
  for (let i = 0; i < 100; i++) gate.succeeded();
  assert.equal(gate.limit, 24, "never above the ceiling");
});

test("Gate: fixed mode starts at the given count and never climbs", () => {
  const gate = new Gate(3);
  assert.equal(gate.fixed, true);
  assert.equal(gate.limit, 3);
  for (let i = 0; i < 50; i++) gate.succeeded();
  assert.equal(gate.limit, 3);
});

test("Gate: backOff halves once per burst, records the reason, then grows by 4 under a lower ceiling", () => {
  const gate = new Gate();
  for (let i = 0; i < 8; i++) gate.succeeded(); // 16
  gate.backOff("HTTP 429");
  assert.equal(gate.limit, 8);
  assert.equal(gate.ceiling, 15);
  assert.equal(gate.reason, "HTTP 429");
  assert.equal(gate.ramping, false);
  gate.backOff("HTTP 503"); // same burst: ignored
  assert.equal(gate.limit, 8);
  assert.equal(gate.reason, "HTTP 429");
  for (let i = 0; i < 8; i++) gate.succeeded();
  assert.equal(gate.limit, 12, "linear growth after a back-off");
  for (let i = 0; i < 12; i++) gate.succeeded();
  assert.equal(gate.limit, 15, "capped at one below what failed");
});

test("Gate: backOff never goes below 4 connections", () => {
  const gate = new Gate(5);
  gate.backOff("connection failed");
  assert.equal(gate.limit, 4);
  assert.equal(gate.ceiling, 4);
  gate.lastBackOff = performance.now() - 2000; // a later burst
  gate.backOff("connection failed");
  assert.equal(gate.limit, 4);
});

test("Gate: acquire waits for a free slot and release wakes waiters", async () => {
  const gate = new Gate(1);
  await gate.acquire();
  assert.equal(gate.active, 1);
  let second = false;
  const waiting = gate.acquire().then(() => {
    second = true;
  });
  await tick();
  assert.equal(second, false);
  gate.release();
  await waiting;
  assert.equal(second, true);
  assert.equal(gate.active, 1);
});

test("Gate: succeeded() that raises the limit wakes a waiter", async () => {
  const gate = new Gate();
  gate.limit = 1;
  gate.ceiling = 2;
  await gate.acquire();
  const waiting = gate.acquire();
  gate.succeeded(); // 1 success >= limit 1 -> limit 2
  await waiting;
  assert.equal(gate.active, 2);
});

test("Gate: acquire throws Cancelled when the signal is already aborted", async () => {
  const gate = new Gate(2);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(gate.acquire(controller.signal), Cancelled);
  assert.equal(gate.active, 0);
});

test("Gate: a waiter woken after its signal aborted gives up", async () => {
  const gate = new Gate(1);
  await gate.acquire();
  const controller = new AbortController();
  const waiting = gate.acquire(controller.signal);
  controller.abort();
  gate.wake(); // woken while the gate is still full
  await assert.rejects(waiting, Cancelled);
  assert.equal(gate.active, 1);
});

test("Gate: a waiter released after its signal aborted gives up instead of taking the slot", async () => {
  const gate = new Gate(1);
  await gate.acquire();
  const controller = new AbortController();
  const waiting = gate.acquire(controller.signal);
  controller.abort();
  gate.release();
  await assert.rejects(waiting, Cancelled);
  assert.equal(gate.active, 0);
});

// --- fetchBytes / fetchText -----------------------------------------------------------------------

test("fetchBytes: plain GET returns the body, headers and url, and sends no credentials", async (t) => {
  const calls = stubFetch(t, () => reply({ body: [1, 2, 3], headers: { "x-test": "yes" } }));
  const result = await fetchBytes("https://cdn.example/a.ts", { pageUrl: PAGE });
  assert.deepEqual(result.bytes, new Uint8Array([1, 2, 3]));
  assert.equal(result.headers.get("x-test"), "yes");
  assert.equal(result.url, "https://cdn.example/a.ts", "falls back to the request url");
  const { init } = calls[0];
  assert.equal(init.credentials, "omit");
  assert.equal(init.cache, "no-store");
  assert.deepEqual(init.headers, {});
  assert.ok(init.signal instanceof AbortSignal);
});

test("fetchBytes: works with no options at all", async (t) => {
  stubFetch(t, () => reply({ body: [7] }));
  const { bytes } = await fetchBytes("https://cdn.example/x");
  assert.deepEqual(bytes, new Uint8Array([7]));
});

test("fetchBytes: a range request sends a Range header and accepts 206", async (t) => {
  const calls = stubFetch(t, () => reply({ status: 206, body: [5, 6] }));
  const controller = new AbortController();
  const { bytes } = await fetchBytes("https://cdn.example/v.mp4", { range: [100, 101], signal: controller.signal });
  assert.deepEqual(bytes, new Uint8Array([5, 6]));
  assert.deepEqual(calls[0].init.headers, { Range: "bytes=100-101" });
  controller.abort();
  assert.equal(calls[0].init.signal.aborted, true, "the caller's signal is combined into the request signal");
});

test("fetchBytes: a server that ignores the range (200) is rejected and its body cancelled", async (t) => {
  const response = reply({ status: 200, body: [1], cancelFails: true });
  stubFetch(t, () => response);
  await assert.rejects(fetchBytes("https://cdn.example/v.mp4", { range: [0, 9] }), /ignored the byte range/);
  assert.equal(response.cancelled.value, true);
});

test("fetchBytes: range ignored with no body to cancel", async (t) => {
  stubFetch(t, () => reply({ status: 200, body: null }));
  await assert.rejects(fetchBytes("https://cdn.example/v.mp4", { range: [0, 9] }), /ignored the byte range/);
});

test("fetchBytes: an HTTP error becomes HttpStatusError carrying Retry-After", async (t) => {
  const response = reply({ status: 429, headers: { "retry-after": "3" }, cancelFails: true });
  stubFetch(t, () => response);
  const error = await fetchBytes("https://cdn.example/a").catch((e) => e);
  assert.ok(error instanceof HttpStatusError);
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, 3);
  assert.equal(response.cancelled.value, true);
});

test("fetchBytes: HTTP error with no Retry-After and no body", async (t) => {
  stubFetch(t, () => reply({ status: 500, body: null }));
  const error = await fetchBytes("https://cdn.example/a").catch((e) => e);
  assert.equal(error.status, 500);
  assert.equal(error.retryAfter, 0);
});

test("fetchBytes: refuses a private address from a public page before fetching", async (t) => {
  const calls = stubFetch(t, () => reply());
  await assert.rejects(fetchBytes("http://192.168.1.5/a.ts", { pageUrl: PAGE }), /local network/);
  assert.equal(calls.length, 0);
});

test("fetchBytes: refuses a redirect that lands on a private address", async (t) => {
  stubFetch(t, () => reply({ url: "http://127.0.0.1/secret", body: [1] }));
  await assert.rejects(fetchBytes("https://cdn.example/a", { pageUrl: PAGE }), /local network/);
});

test("fetchBytes: a public redirect is followed and its final url reported", async (t) => {
  stubFetch(t, () => reply({ url: "https://cdn2.example/b", body: [4] }));
  const result = await fetchBytes("https://cdn.example/a", { pageUrl: PAGE });
  assert.equal(result.url, "https://cdn2.example/b");
});

test("fetchBytes: a same-url response skips the redirect check", async (t) => {
  stubFetch(t, () => reply({ url: "https://cdn.example/a", body: [4] }));
  const result = await fetchBytes("https://cdn.example/a", { pageUrl: PAGE });
  assert.equal(result.url, "https://cdn.example/a");
});

test("fetchBytes: a network error is passed through when not cancelled", async (t) => {
  stubFetch(t, () => {
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(fetchBytes("https://cdn.example/a"), TypeError);
  await assert.rejects(fetchBytes("https://cdn.example/a", { signal: new AbortController().signal }), TypeError);
});

test("fetchBytes: a fetch that fails because the caller aborted becomes Cancelled", async (t) => {
  const controller = new AbortController();
  stubFetch(t, () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  });
  await assert.rejects(fetchBytes("https://cdn.example/a", { signal: controller.signal }), Cancelled);
});

test("fetchBytes: maxBytes rejects an oversized Content-Length without reading the body", async (t) => {
  let read = false;
  const response = reply({ headers: { "content-length": "11" }, cancelFails: true,
    arrayBuffer: async () => {
      read = true;
      return new ArrayBuffer(11);
    } });
  stubFetch(t, () => response);
  await assert.rejects(fetchBytes("https://cdn.example/p.m3u8", { maxBytes: 10 }), /too large/);
  assert.equal(read, false);
  assert.equal(response.cancelled.value, true);
});

test("fetchBytes: maxBytes oversize with no body to cancel", async (t) => {
  stubFetch(t, () => reply({ headers: { "content-length": "11" }, body: null }));
  await assert.rejects(fetchBytes("https://cdn.example/p.m3u8", { maxBytes: 10 }), /too large/);
});

test("fetchBytes: maxBytes also checks the real body size when Content-Length is missing or wrong", async (t) => {
  stubFetch(t, () => reply({ body: new Uint8Array(11) }));
  await assert.rejects(fetchBytes("https://cdn.example/p.m3u8", { maxBytes: 10 }), /too large/);
  stubFetch(t, () => reply({ body: new Uint8Array(11), headers: { "content-length": "5" } }));
  await assert.rejects(fetchBytes("https://cdn.example/p.m3u8", { maxBytes: 10 }), /too large/);
});

test("fetchBytes: a body exactly at maxBytes is accepted", async (t) => {
  stubFetch(t, () => reply({ body: new Uint8Array(10), headers: { "content-length": "10" } }));
  const { bytes } = await fetchBytes("https://cdn.example/p.m3u8", { maxBytes: 10 });
  assert.equal(bytes.length, 10);
});

test("fetchBytes: a body read cut off by the caller's abort becomes Cancelled", async (t) => {
  const controller = new AbortController();
  stubFetch(t, () => reply({ arrayBuffer: async () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  } }));
  await assert.rejects(fetchBytes("https://cdn.example/a", { signal: controller.signal }), Cancelled);
});

test("fetchBytes: a body read error without an abort is passed through", async (t) => {
  stubFetch(t, () => reply({ arrayBuffer: async () => {
    throw new TypeError("network reset");
  } }));
  await assert.rejects(fetchBytes("https://cdn.example/a"), /network reset/);
});

test("fetchText decodes UTF-8 and reports the final url", async (t) => {
  stubFetch(t, () => reply({ body: new TextEncoder().encode("#EXTM3U\nhé"), url: "https://cdn.example/final" }));
  const result = await fetchText("https://cdn.example/start");
  assert.equal(result.text, "#EXTM3U\nhé");
  assert.equal(result.url, "https://cdn.example/final");
  assert.ok(result.headers instanceof Headers);
});

test("fetchText works without options", async (t) => {
  stubFetch(t, () => reply({ body: new TextEncoder().encode("ok") }));
  assert.equal((await fetchText("https://cdn.example/start")).text, "ok");
});

// --- runJobs --------------------------------------------------------------------------------------

const jobsFor = (name, count) => Array.from({ length: count }, (_, i) => ({ url: `https://cdn.example/${name}/${i}`,
  range: null }));
const pieceOf = (url) => new TextEncoder().encode(url);

test("runJobs: every piece is fetched and consumed in order, with progress and stats", async (t) => {
  stubFetch(t, (url) => reply({ body: pieceOf(url) }));
  const written = [];
  const progress = [];
  const stats = await runJobs([{ jobs: jobsFor("v", 5), consume: async (i, bytes) => {
    written.push([i, new TextDecoder().decode(bytes)]);
  } }], { gate: new Gate(), pageUrl: PAGE, onProgress: (p) => progress.push(p) });
  assert.deepEqual(written.map(([i]) => i), [0, 1, 2, 3, 4]);
  assert.deepEqual(written.map(([, text]) => text), jobsFor("v", 5).map((job) => job.url));
  assert.equal(stats.completed, 5);
  assert.equal(stats.total, 5);
  assert.equal(stats.bytes, jobsFor("v", 5).reduce((sum, job) => sum + job.url.length, 0));
  const last = progress[progress.length - 1];
  assert.equal(last.completed, 5);
  assert.equal(last.connections, 8);
  assert.equal(last.throttleReason, "");
  assert.ok(last.elapsed >= 0);
  assert.ok(progress.length < 5 + 1, "progress reports are throttled");
});

test("runJobs: pieces that arrive out of order are still consumed in order", async (t) => {
  const pending = new Map();
  stubFetch(t, (url) => {
    const d = deferred();
    pending.set(url, d);
    return d.promise;
  });
  const written = [];
  const run = runJobs([{ jobs: jobsFor("v", 3), consume: async (i) => written.push(i) }], { gate: new Gate() });
  await tick();
  assert.equal(pending.size, 3);
  pending.get("https://cdn.example/v/2").resolve(reply({ body: [2] }));
  pending.get("https://cdn.example/v/1").resolve(reply({ body: [1] }));
  await tick();
  assert.deepEqual(written, [], "nothing written until piece 0 arrives");
  pending.get("https://cdn.example/v/0").resolve(reply({ body: [0] }));
  await run;
  assert.deepEqual(written, [0, 1, 2]);
});

test("runJobs: an empty job list finishes at once", async (t) => {
  const calls = stubFetch(t, () => reply());
  const progress = [];
  const stats = await runJobs([{ jobs: [], consume: async () => {} }], { gate: new Gate(),
    onProgress: (p) => progress.push(p) });
  assert.equal(stats.total, 0);
  assert.equal(calls.length, 0);
  assert.equal(progress.length, 1);
});

test("runJobs: never runs more requests at once than the gate allows", async (t) => {
  let active = 0;
  let peak = 0;
  stubFetch(t, async () => {
    active++;
    peak = Math.max(peak, active);
    await tick();
    active--;
    return reply({ body: [1] });
  });
  await runJobs([{ jobs: jobsFor("v", 12), consume: async () => {} }], { gate: new Gate(4) });
  assert.equal(peak, 4);
});

test("runJobs: the window bounds how far fetching runs ahead of a slow writer", async (t) => {
  const calls = stubFetch(t, () => reply({ body: [1] }));
  const firstWrite = deferred();
  let firstSeen = false;
  const run = runJobs([{ jobs: jobsFor("v", 10), consume: async (i) => {
    if (i === 0) {
      firstSeen = true;
      await firstWrite.promise;
    }
  } }], { gate: new Gate(), window: 3 });
  for (let i = 0; i < 10 && !firstSeen; i++) await tick();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls.length, 3, "only `window` pieces fetched ahead of the stuck write");
  firstWrite.resolve();
  await run;
  assert.equal(calls.length, 10);
});

test("runJobs: tracks advance together (round-robin by share done)", async (t) => {
  const calls = stubFetch(t, () => reply({ body: [1] }));
  await runJobs([
    { jobs: jobsFor("video", 4), consume: async () => {} },
    { jobs: jobsFor("audio", 2), consume: async () => {} },
  ], { gate: new Gate(1) });
  assert.deepEqual(calls.map((c) => c.url.split("/").slice(-2).join("/")),
    ["video/0", "audio/0", "video/1", "video/2", "audio/1", "video/3"]);
});

test("runJobs: passes each job's byte range on", async (t) => {
  const calls = stubFetch(t, () => reply({ status: 206, body: [1] }));
  await runJobs([{ jobs: [{ url: "https://cdn.example/f.mp4", range: [10, 19] }], consume: async () => {} }],
    { gate: new Gate() });
  assert.deepEqual(calls[0].init.headers, { Range: "bytes=10-19" });
});

test("runJobs: retries 5xx with growing back-off and then succeeds, without throttling", async (t) => {
  const delays = instantTimers(t);
  stubFetch(t, (url, init, n) => (n < 3 ? reply({ status: 500 }) : reply({ body: [9] })));
  const gate = new Gate();
  const written = [];
  await runJobs([{ jobs: jobsFor("v", 1), consume: async (i, b) => written.push([...b]) }], { gate });
  assert.deepEqual(written, [[9]]);
  const backoffs = delays.filter((ms) => ms < 90000);
  assert.equal(backoffs.length, 3);
  [500, 1000, 2000].forEach((base, i) => assert.ok(backoffs[i] >= base && backoffs[i] < base + 200, `${backoffs[i]}`));
  assert.equal(gate.limit, 8, "a plain 500 is not pushback");
  assert.equal(gate.reason, "");
});

test("runJobs: 429 with Retry-After waits that long and halves the gate", async (t) => {
  const delays = instantTimers(t);
  stubFetch(t, (url, init, n) => (n === 0 ? reply({ status: 429, headers: { "retry-after": "2" } })
    : reply({ body: [1] })));
  const gate = new Gate(16);
  const progress = [];
  await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate, onProgress: (p) => progress.push(p) });
  assert.ok(delays.includes(2000));
  assert.equal(gate.limit, 8);
  assert.equal(gate.reason, "HTTP 429");
  assert.equal(progress[progress.length - 1].throttleReason, "HTTP 429");
});

test("runJobs: 503 and 403 count as pushback", async (t) => {
  instantTimers(t);
  for (const status of [503, 403]) {
    stubFetch(t, (url, init, n) => (n === 0 ? reply({ status }) : reply({ body: [1] })));
    const gate = new Gate(8);
    await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate });
    assert.equal(gate.reason, `HTTP ${status}`);
    assert.equal(gate.limit, 4);
  }
});

test("runJobs: connection failures and timeouts are retried as pushback", async (t) => {
  instantTimers(t);
  stubFetch(t, () => {
    throw new TypeError("Failed to fetch");
  });
  stubFetch(t, (url, init, n) => {
    if (n === 0) throw new TypeError("Failed to fetch");
    return reply({ body: [1] });
  });
  let gate = new Gate(8);
  await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate });
  assert.equal(gate.reason, "connection failed");

  stubFetch(t, (url, init, n) => {
    if (n === 0) throw timeoutError();
    return reply({ body: [1] });
  });
  gate = new Gate(8);
  await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate });
  assert.equal(gate.reason, "timed out waiting for a response");
});

test("runJobs: 404 is not retried and fails the whole run", async (t) => {
  const calls = stubFetch(t, () => reply({ status: 404 }));
  const error = await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate: new Gate() })
    .catch((e) => e);
  assert.ok(error instanceof HttpStatusError);
  assert.equal(error.status, 404);
  assert.equal(calls.length, 1);
});

test("runJobs: an unexpected error (range ignored) is not retried", async (t) => {
  const calls = stubFetch(t, () => reply({ status: 200, body: [1] }));
  await assert.rejects(runJobs([{ jobs: [{ url: "https://cdn.example/f", range: [0, 1] }], consume: async () => {} }],
    { gate: new Gate() }), /ignored the byte range/);
  assert.equal(calls.length, 1);
});

test("runJobs: gives up after 8 attempts with the last error, without sleeping after the last", async (t) => {
  const delays = instantTimers(t);
  const calls = stubFetch(t, () => reply({ status: 502 }));
  const error = await runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }], { gate: new Gate() })
    .catch((e) => e);
  assert.equal(error.status, 502);
  assert.equal(calls.length, 8);
  const backoffs = delays.filter((ms) => ms < 90000);
  assert.equal(backoffs.length, 7);
  assert.ok(backoffs[6] >= 15000 && backoffs[6] < 15200, "capped at 15 s plus jitter");
});

test("runJobs: refuses private addresses from a public page without retrying", async (t) => {
  const calls = stubFetch(t, () => reply());
  await assert.rejects(runJobs([{ jobs: [{ url: "http://10.0.0.1/x", range: null }], consume: async () => {} }],
    { gate: new Gate(), pageUrl: PAGE }), /local network/);
  assert.equal(calls.length, 0);
});

test("runJobs: a failing consume() stops the run with that error", async (t) => {
  stubFetch(t, () => reply({ body: [1] }));
  const written = [];
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 6), consume: async (i) => {
    if (i === 2) throw new Error("disk full");
    written.push(i);
  } }], { gate: new Gate(1) }), /disk full/);
  assert.deepEqual(written, [0, 1]);
});

test("runJobs: one failure aborts the other requests in flight and the first error wins", async (t) => {
  const signals = [];
  stubFetch(t, (url, init) => {
    signals.push(init.signal);
    if (url.endsWith("/1")) return reply({ status: 410 });
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  });
  const error = await runJobs([{ jobs: jobsFor("v", 3), consume: async () => {} }], { gate: new Gate() })
    .catch((e) => e);
  assert.equal(error.status, 410);
  assert.ok(signals.every((signal) => signal.aborted));
});

test("runJobs: the caller's abort cancels requests in flight", async (t) => {
  const controller = new AbortController();
  stubFetch(t, (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  const run = runJobs([{ jobs: jobsFor("v", 3), consume: async () => {} }], { gate: new Gate(),
    signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(run, Cancelled);
});

test("runJobs: a signal aborted before starting still ends in Cancelled", async (t) => {
  stubFetch(t, () => reply());
  const controller = new AbortController();
  controller.abort();
  const written = [];
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 2), consume: async (i) => written.push(i) }],
    { gate: new Gate(), signal: controller.signal }), Cancelled);
});

// Regression: an already-aborted signal never fires "abort", so runJobs used to download every piece first.
test("runJobs: a signal aborted before starting fetches nothing", async (t) => {
  const calls = stubFetch(t, () => reply());
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 2), consume: async () => {} }],
    { gate: new Gate(), signal: controller.signal }), Cancelled);
  assert.equal(calls.length, 0);
});

test("runJobs: cancelling during a retry wait stops at once", async (t) => {
  const controller = new AbortController();
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms < 90000) realSetTimeout(() => controller.abort(), 0); // abort while sleeping
    return realSetTimeout(fn, ms < 90000 ? 50 : ms, ...args);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  const calls = stubFetch(t, () => reply({ status: 500 }));
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }],
    { gate: new Gate(), signal: controller.signal }), Cancelled);
  assert.equal(calls.length, 1);
});

test("runJobs: cancelling right as a retry wait ends does not start another attempt", async (t) => {
  const controller = new AbortController();
  instantTimers(t, (ms) => {
    if (ms < 90000) controller.abort(); // the wait resolved, then the user cancels before the next try
  });
  const calls = stubFetch(t, () => reply({ status: 500 }));
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }],
    { gate: new Gate(), signal: controller.signal }), Cancelled);
  assert.equal(calls.length, 1);
});

test("runJobs: an error that is not Cancelled but arrives after the abort is reported as Cancelled", async (t) => {
  const controller = new AbortController();
  stubFetch(t, () => reply({ arrayBuffer: async () => {
    controller.abort();
    throw new TypeError("connection reset"); // fetchBytes maps this to Cancelled
  } }));
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 1), consume: async () => {} }],
    { gate: new Gate(), signal: controller.signal }), Cancelled);
});

test("runJobs: cancelling while the last piece is being written reports Cancelled", async (t) => {
  stubFetch(t, () => reply({ body: [1] }));
  const controller = new AbortController();
  const run = runJobs([{ jobs: jobsFor("v", 1), consume: async () => {
    controller.abort();
  } }], { gate: new Gate(), signal: controller.signal });
  await assert.rejects(run, Cancelled);
});

test("runJobs: cancelling after the scheduler finished but before writing drained reports Cancelled", async (t) => {
  stubFetch(t, () => reply({ body: [1] }));
  const controller = new AbortController();
  const gate = new Gate();
  const run = runJobs([{ jobs: jobsFor("v", 1), consume: async () => {
    await tick(); // the scheduler loop exits while this write is still going
    controller.abort();
  } }], { gate, signal: controller.signal });
  await assert.rejects(run, Cancelled);
});

test("runJobs: removes its abort listener from the caller's signal when done", async (t) => {
  stubFetch(t, () => reply({ body: [1] }));
  const controller = new AbortController();
  const added = [];
  const removed = [];
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, fn, opts) => {
    added.push(fn);
    add(type, fn, opts);
  };
  signal.removeEventListener = (type, fn) => {
    removed.push(fn);
    remove(type, fn);
  };
  await runJobs([{ jobs: jobsFor("v", 2), consume: async () => {} }], { gate: new Gate(), signal });
  assert.ok(removed.includes(added[0]));
});

test("runJobs: an unexpected internal error is rethrown as is", async (t) => {
  stubFetch(t, () => reply({ body: [1] }));
  const gate = new Gate();
  let reads = 0;
  Object.defineProperty(gate, "limit", { get() {
    // read 1: scheduler, read 2: acquire() for the first job, read 3: scheduler again
    if (++reads === 3) throw new Error("gate broke");
    return 8;
  } });
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 3), consume: async () => {} }], { gate }), /gate broke/);
});

// Regression: an onProgress callback that threw used to drop that piece silently (and leave an unhandled
// rejection) while runJobs still resolved as if everything had been written.
test("runJobs: a throwing onProgress fails the run instead of silently dropping a piece", async (t) => {
  stubFetch(t, (url) => reply({ body: pieceOf(url) }));
  const written = [];
  await assert.rejects(runJobs([{ jobs: jobsFor("v", 3), consume: async (i) => written.push(i) }],
    { gate: new Gate(), onProgress: () => { throw new Error("progress broke"); } }), /progress broke/);
});
