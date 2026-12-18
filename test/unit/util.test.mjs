import test from "node:test";
import assert from "node:assert/strict";
import {
  Cancelled, HttpStatusError, MAX_PLAYLIST_BYTES, MAX_SEGMENTS, checkAllowed, hexToBytes, httpUrl,
  isPrivateHost, parseRetryAfter, safeName, sequenceIv, sleep,
} from "../../engine/util.js";

test("Cancelled is an Error flagged as cancelled", () => {
  const error = new Cancelled();
  assert.ok(error instanceof Error);
  assert.equal(error.message, "Cancelled.");
  assert.equal(error.cancelled, true);
});

test("HttpStatusError carries the status and an optional Retry-After", () => {
  const plain = new HttpStatusError(404);
  assert.ok(plain instanceof Error);
  assert.equal(plain.message, "HTTP 404");
  assert.equal(plain.status, 404);
  assert.equal(plain.retryAfter, 0);
  assert.equal(new HttpStatusError(429, 7).retryAfter, 7);
});

test("limits: 5 MiB playlists and 10000 pieces", () => {
  assert.equal(MAX_PLAYLIST_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_SEGMENTS, 10000);
});

test("sleep resolves after the delay without a signal", async () => {
  const started = Date.now();
  assert.equal(await sleep(15), undefined);
  assert.ok(Date.now() - started >= 10);
});

test("sleep resolves with a signal that never aborts", async () => {
  await sleep(1, new AbortController().signal);
});

test("sleep rejects at once with Cancelled when the signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sleep(10_000, controller.signal), (error) => error instanceof Cancelled);
});

test("sleep rejects with Cancelled when aborted mid-wait, and stops its timer", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(10_000, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, Cancelled);
  assert.ok(Date.now() - started < 5000);
});

test("httpUrl resolves relative addresses against the base", () => {
  assert.equal(httpUrl("seg/1.ts", "https://cdn.example.com/v/index.m3u8"), "https://cdn.example.com/v/seg/1.ts");
  assert.equal(httpUrl("http://example.com"), "http://example.com/");
});

test("httpUrl rejects unparsable addresses with a short message", () => {
  assert.throws(() => httpUrl("not a url"), /^Error: Not a valid address: not a url$/);
  assert.throws(() => httpUrl(undefined), /Not a valid address: undefined/);
  const long = "x".repeat(200);
  assert.throws(() => httpUrl(long), (error) => error.message === `Not a valid address: ${"x".repeat(80)}`);
});

test("httpUrl refuses non-HTTP schemes", () => {
  for (const raw of ["file:///etc/passwd", "data:text/plain,hi", "javascript:alert(1)", "ftp://example.com/a"]) {
    assert.throws(() => httpUrl(raw), /Only HTTP and HTTPS addresses can be saved\./, raw);
  }
});

test("isPrivateHost delegates to the shared hosts.js rule", () => {
  assert.equal(isPrivateHost("192.168.0.1"), true);
  assert.equal(isPrivateHost("example.com"), false);
  assert.equal(typeof globalThis.isPrivateHost, "function"); // defined by the side-effect import
  assert.equal(typeof globalThis.mayFetch, "function");
});

test("checkAllowed lets public addresses and private-from-private through", () => {
  assert.doesNotThrow(() => checkAllowed("https://cdn.example.com/a.m3u8", "https://example.com/"));
  assert.doesNotThrow(() => checkAllowed("http://192.168.1.2/a.m3u8", "http://192.168.1.10/"));
});

test("checkAllowed throws for a local address reached from a public page", () => {
  assert.throws(() => checkAllowed("http://127.0.0.1/a.m3u8", "https://example.com/"),
    /This stream points at your local network, which a public page is not allowed to reach\./);
});

test("safeName replaces forbidden characters and trims", () => {
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j");
  assert.equal(safeName("tab\tand\u0001ctl"), "tab_and_ctl");
  assert.equal(safeName("  many    spaces  "), "many spaces");
  assert.equal(safeName("..hidden.."), "hidden");
  assert.equal(safeName(". . name . ."), "name");
  assert.equal(safeName("y".repeat(300)).length, 120);
});

test("safeName falls back to 'video'", () => {
  assert.equal(safeName(""), "video");
  assert.equal(safeName(null), "video");
  assert.equal(safeName(undefined), "video");
  assert.equal(safeName("...."), "video");
  assert.equal(safeName("   "), "video");
  assert.equal(safeName(42), "42");
});

test("parseRetryAfter clamps seconds to 0..10 and ignores junk", () => {
  assert.equal(parseRetryAfter("3"), 3);
  assert.equal(parseRetryAfter("120"), 10);
  assert.equal(parseRetryAfter("-5"), 0);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT"), 0);
  assert.equal(parseRetryAfter(null), 0);
});

test("hexToBytes turns an AES IV into 16 bytes", () => {
  assert.deepEqual([...hexToBytes("0x000102030405060708090A0B0C0D0E0F")], Array.from({ length: 16 }, (_, i) => i));
  assert.deepEqual([...hexToBytes("0XFF")], [...new Array(15).fill(0), 255]); // left-padded
  assert.deepEqual([...hexToBytes("01".repeat(20))], new Array(16).fill(1)); // keeps the last 32 digits
});

test("sequenceIv encodes the media sequence big-endian in the last 8 bytes", () => {
  assert.deepEqual([...sequenceIv(0)], new Array(16).fill(0));
  assert.deepEqual([...sequenceIv(1)], [...new Array(15).fill(0), 1]);
  assert.deepEqual([...sequenceIv(0x0102)], [...new Array(14).fill(0), 1, 2]);
  // Values wider than 64 bits are truncated to the low 8 bytes, the upper half stays zero.
  const huge = sequenceIv((1n << 64n) + 5n);
  assert.deepEqual([...huge], [...new Array(15).fill(0), 5]);
  const max64 = sequenceIv((1n << 64n) - 1n);
  assert.deepEqual([...max64], [...new Array(8).fill(0), ...new Array(8).fill(255)]);
});
