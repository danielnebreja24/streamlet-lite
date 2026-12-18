// Fetching pieces in parallel: a connection gate that grows while the host keeps answering and halves
// when it pushes back, retries with back-off, and per-track ordered delivery so pieces can be written
// in order while later ones are still arriving.

import { Cancelled, HttpStatusError, checkAllowed, parseRetryAfter, sleep } from "./util.js";

const START_CONNECTIONS = 8;
const AUTO_MAX_CONNECTIONS = 24;
const MIN_CONNECTIONS = 4;
const ATTEMPTS = 8;
const RETRY_MAX_DELAY_MS = 15000;
const REQUEST_TIMEOUT_MS = 90000;
const NO_RETRY_STATUS = new Set([400, 401, 404, 410, 451]);
const BACK_OFF_STATUS = new Set([403, 429, 503]);

export class Gate {
  // fixed > 0: start at exactly that many connections and never go above it (it still backs off).
  constructor(fixed = 0) {
    this.fixed = fixed > 0;
    this.ceiling = this.fixed ? fixed : AUTO_MAX_CONNECTIONS;
    this.limit = this.fixed ? fixed : START_CONNECTIONS;
    this.ramping = !this.fixed;
    this.reason = "";
    this.active = 0;
    this.successes = 0;
    this.lastBackOff = -Infinity;
    this.waiters = [];
  }

  async acquire(signal) {
    while (this.active >= this.limit) {
      if (signal?.aborted) throw new Cancelled();
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    if (signal?.aborted) throw new Cancelled();
    this.active++;
  }

  release() {
    this.active--;
    this.wake();
  }

  wake() {
    const waiters = this.waiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  succeeded() {
    this.successes++;
    if (this.successes >= this.limit && this.limit < this.ceiling) {
      this.limit = Math.min(this.ceiling, this.ramping ? this.limit * 2 : this.limit + 4);
      this.successes = 0;
      this.wake();
    }
  }

  backOff(reason) {
    const now = performance.now();
    if (now - this.lastBackOff < 1000) return; // one failed burst halves it once
    this.lastBackOff = now;
    this.reason = reason;
    this.ramping = false;
    this.successes = 0;
    this.ceiling = Math.max(MIN_CONNECTIONS, this.limit - 1); // do not climb back to what failed
    this.limit = Math.max(MIN_CONNECTIONS, Math.floor(this.limit / 2));
  }
}

function pushbackReason(error) {
  if (error instanceof HttpStatusError) return BACK_OFF_STATUS.has(error.status) ? `HTTP ${error.status}` : "";
  if (error?.name === "TimeoutError") return "timed out waiting for a response";
  return "connection failed"; // a TypeError: the only other kind fetchWithRetry retries
}

// One GET. range = [start, endInclusive] or null. Returns the body as a Uint8Array.
export async function fetchBytes(url, { range = null, signal, pageUrl, maxBytes = 0 } = {}) {
  checkAllowed(url, pageUrl);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(url, {
    credentials: "omit",
    cache: "no-store",
    headers: range ? { Range: `bytes=${range[0]}-${range[1]}` } : {},
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((error) => {
    if (signal?.aborted) throw new Cancelled();
    throw error;
  });
  if (response.url && response.url !== url) checkAllowed(response.url, pageUrl); // after redirects
  if (response.status !== 200 && response.status !== 206) {
    response.body?.cancel().catch(() => {});
    throw new HttpStatusError(response.status, parseRetryAfter(response.headers.get("retry-after")));
  }
  if (range && response.status !== 206) {
    response.body?.cancel().catch(() => {});
    throw new Error("The server ignored the byte range, so this stream cannot be saved piece by piece.");
  }
  if (maxBytes) {
    const length = Number(response.headers.get("content-length")) || 0;
    if (length > maxBytes) {
      response.body?.cancel().catch(() => {});
      throw new Error("The playlist is too large.");
    }
  }
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (maxBytes && bytes.length > maxBytes) throw new Error("The playlist is too large.");
    return { bytes, headers: response.headers, url: response.url || url };
  } catch (error) {
    if (signal?.aborted) throw new Cancelled();
    throw error;
  }
}

export async function fetchText(url, options = {}) {
  const { bytes, headers, url: finalUrl } = await fetchBytes(url, options);
  return { text: new TextDecoder().decode(bytes), headers, url: finalUrl };
}

async function fetchWithRetry(job, gate, signal, pageUrl) {
  let lastError;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (signal.aborted) throw new Cancelled();
    await gate.acquire(signal);
    try {
      const { bytes } = await fetchBytes(job.url, { range: job.range, signal, pageUrl });
      gate.succeeded();
      return bytes;
    } catch (error) {
      if (error instanceof Cancelled || signal.aborted) throw new Cancelled();
      lastError = error;
      if (NO_RETRY_STATUS.has(error.status)) break;
      if (!(error instanceof HttpStatusError) && !(error instanceof TypeError) && error?.name !== "TimeoutError") break;
      const reason = pushbackReason(error);
      if (reason) gate.backOff(reason);
    } finally {
      gate.release();
    }
    if (attempt + 1 < ATTEMPTS) {
      const delay = lastError?.retryAfter ? lastError.retryAfter * 1000
        : Math.min(RETRY_MAX_DELAY_MS, 500 * 2 ** attempt) + Math.random() * 200;
      await sleep(delay, signal);
    }
  }
  throw lastError;
}

// tracks: [{ jobs: [{ url, range }], consume: async (index, bytes) => void }]
// Pieces of one track are handed to consume() strictly in order. At most `window` pieces per track
// are held ahead of the next one to write, so memory stays bounded even if one piece is slow.
export async function runJobs(tracks, { gate, signal, pageUrl, onProgress, window = 48 }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort(); // an already-aborted signal never fires "abort"
  const inner = controller.signal;

  const total = tracks.reduce((sum, track) => sum + track.jobs.length, 0);
  const stats = { completed: 0, total, bytes: 0, started: performance.now() };
  const states = tracks.map((track) => ({
    ...track, nextToStart: 0, nextToWrite: 0, ready: new Map(), draining: Promise.resolve(),
  }));
  let failure = null;
  let wakeScheduler;
  let lastReport = 0;

  const report = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    onProgress?.({ ...stats, connections: gate.limit, throttleReason: gate.reason,
      elapsed: (now - stats.started) / 1000 });
  };

  const fail = (error) => {
    if (!failure) failure = error;
    controller.abort();
    wakeScheduler?.();
  };

  const deliver = (state, index, bytes) => {
    state.ready.set(index, bytes);
    state.draining = state.draining.then(async () => {
      while (!failure && state.ready.has(state.nextToWrite)) {
        const piece = state.ready.get(state.nextToWrite);
        state.ready.delete(state.nextToWrite);
        await state.consume(state.nextToWrite, piece);
        state.nextToWrite++;
        wakeScheduler?.();
      }
    }).catch(fail);
  };

  const nextJob = () => {
    // round-robin over tracks so video and audio advance together
    let best = null;
    for (const state of states) {
      if (state.nextToStart >= state.jobs.length) continue;
      if (state.nextToStart >= state.nextToWrite + window) continue;
      if (!best || state.nextToStart / state.jobs.length < best.nextToStart / best.jobs.length) best = state;
    }
    if (!best) return null;
    return { state: best, index: best.nextToStart++ };
  };

  const inFlight = new Set();
  try {
    while (!failure) {
      if (inner.aborted) throw new Cancelled();
      const allStarted = states.every((state) => state.nextToStart >= state.jobs.length);
      if (allStarted && !inFlight.size) break;
      const next = inFlight.size < gate.limit ? nextJob() : null;
      if (next) {
        const task = fetchWithRetry(next.state.jobs[next.index], gate, inner, pageUrl).then((bytes) => {
          stats.completed++;
          stats.bytes += bytes.length;
          deliver(next.state, next.index, bytes);
          report(stats.completed === total);
        }, fail).catch(fail).finally(() => {
          inFlight.delete(task);
          wakeScheduler?.();
        });
        inFlight.add(task);
        continue;
      }
      await new Promise((resolve) => {
        wakeScheduler = resolve;
      });
      wakeScheduler = null;
    }
    await Promise.allSettled([...inFlight]);
    await Promise.all(states.map((state) => state.draining));
    if (failure) throw failure;
    if (signal?.aborted) throw new Cancelled();
    report(true);
    return stats;
  } catch (error) {
    controller.abort();
    await Promise.allSettled([...inFlight]);
    throw signal?.aborted ? new Cancelled() : failure || error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
