// background.js: media detection from webRequest events, per-tab lists, stream-piece probing and the
// content script's "found" message.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setup, flush, headersReceived, senders, NO_RESPONSE } from "../helpers/fake-chrome-background.mjs";

const tabItems = (session, tabId = 7) => session.peek(`tab:${tabId}`) || {};

// A fetch() fake whose response body starts with the given bytes.
function bodyFetch(bytes, { ok = true, log = [] } = {}) {
  const fetch = async (url, options) => {
    log.push({ url, options });
    return { ok, body: { getReader: () => ({ read: async () => ({ value: bytes && new Uint8Array(bytes), done: !bytes }) }) } };
  };
  fetch.log = log;
  return fetch;
}

const box = (tag) => [0, 0, 0, 24, ...[...tag].map((c) => c.charCodeAt(0)), 0, 0, 0, 0];
const ftyp = box("ftyp");

async function receive(env, overrides) {
  env.chrome.webRequest.onHeadersReceived.fire(headersReceived(overrides));
  await flush();
}

describe("request headers (Referer/Origin capture)", () => {
  test("keeps only Referer and Origin from GET requests in tabs and attaches them to the playlist", async () => {
    const env = setup();
    const { onBeforeSendHeaders, onHeadersReceived } = env.chrome.webRequest;
    const listener = onBeforeSendHeaders.listeners[0];
    assert.deepEqual(listener.args, [
      { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] }, ["requestHeaders", "extraHeaders"]]);
    onBeforeSendHeaders.fire({ requestId: "a", tabId: 7, method: "GET", requestHeaders: [
      { name: "Referer", value: "https://site.example/watch" }, { name: "ORIGIN", value: "https://site.example" },
      { name: "Cookie", value: "secret=1" }, { name: "Authorization", value: "Bearer x" }, { name: "origin", value: "" },
    ] });
    onHeadersReceived.fire(headersReceived({ requestId: "a", url: "https://cdn.example/master.m3u8" }));
    await flush();
    const item = tabItems(env.session)["https://cdn.example/master.m3u8"];
    assert.deepEqual(item.headers, { referer: "https://site.example/watch", origin: "https://site.example" });
    assert.equal(item.referer, "https://site.example/watch");
  });

  test("ignores background requests, non-GET requests and requests without the headers", async () => {
    const env = setup();
    const { onBeforeSendHeaders, onHeadersReceived } = env.chrome.webRequest;
    const ref = [{ name: "Referer", value: "https://site.example/" }];
    onBeforeSendHeaders.fire({ requestId: "bg", tabId: -1, method: "GET", requestHeaders: ref });
    onBeforeSendHeaders.fire({ requestId: "post", tabId: 7, method: "POST", requestHeaders: ref });
    onBeforeSendHeaders.fire({ requestId: "none", tabId: 7, method: "GET" });
    onBeforeSendHeaders.fire({ requestId: "other", tabId: 7, method: "GET", requestHeaders: [{ name: "Accept", value: "*/*" }] });
    for (const requestId of ["post", "none", "other"]) {
      onHeadersReceived.fire(headersReceived({ requestId, url: `https://cdn.example/${requestId}.m3u8` }));
    }
    await flush();
    for (const id of ["post", "none", "other"]) {
      const item = tabItems(env.session)[`https://cdn.example/${id}.m3u8`];
      assert.deepEqual(item.headers, {}, id);
      assert.equal(item.referer, "https://site.example", "falls back to the initiator");
    }
  });

  test("captured headers are dropped when the request completes or fails", async () => {
    const env = setup();
    const { onBeforeSendHeaders, onHeadersReceived, onCompleted, onErrorOccurred } = env.chrome.webRequest;
    const ref = [{ name: "Referer", value: "https://site.example/" }];
    onBeforeSendHeaders.fire({ requestId: "c", tabId: 7, method: "GET", requestHeaders: ref });
    onBeforeSendHeaders.fire({ requestId: "e", tabId: 7, method: "GET", requestHeaders: ref });
    onCompleted.fire({ requestId: "c" });
    onErrorOccurred.fire({ requestId: "e" });
    onHeadersReceived.fire(headersReceived({ requestId: "c", url: "https://cdn.example/c.m3u8" }));
    onHeadersReceived.fire(headersReceived({ requestId: "e", url: "https://cdn.example/e.m3u8" }));
    await flush();
    assert.deepEqual(tabItems(env.session)["https://cdn.example/c.m3u8"].headers, {});
    assert.deepEqual(tabItems(env.session)["https://cdn.example/e.m3u8"].headers, {});
  });
});

describe("onHeadersReceived detection", () => {
  test("ignores background, non-GET and unsuccessful responses (and forgets their headers)", async () => {
    const env = setup();
    const { onBeforeSendHeaders } = env.chrome.webRequest;
    onBeforeSendHeaders.fire({ requestId: "x", tabId: 7, method: "GET", requestHeaders: [{ name: "Referer", value: "https://a.example/" }] });
    await receive(env, { requestId: "x", statusCode: 404, url: "https://cdn.example/x.m3u8" });
    await receive(env, { tabId: -1, url: "https://cdn.example/bg.m3u8" });
    await receive(env, { method: "HEAD", url: "https://cdn.example/head.m3u8" });
    await receive(env, { statusCode: 302, url: "https://cdn.example/redirect.m3u8" });
    assert.deepEqual(tabItems(env.session), {});
    await receive(env, { requestId: "x", url: "https://cdn.example/x.m3u8" });
    assert.deepEqual(tabItems(env.session)["https://cdn.example/x.m3u8"].headers, {}, "headers forgotten after the 404");
  });

  test("lists HLS and DASH manifests by extension or content type, with a badge", async () => {
    const env = setup({ now: 5000 });
    await receive(env, { url: "https://cdn.example/a.m3u8?token=1" });
    await receive(env, { url: "https://cdn.example/b.mpd#x" });
    await receive(env, { url: "https://cdn.example/playlist", statusCode: 206,
      responseHeaders: [{ name: "Content-Type", value: "application/vnd.apple.mpegURL; charset=utf-8" }] });
    await receive(env, { url: "https://cdn.example/manifest", responseHeaders: [{ name: "content-type", value: "application/dash+xml" }] });
    const items = tabItems(env.session);
    assert.deepEqual(Object.keys(items).sort(), ["https://cdn.example/a.m3u8?token=1", "https://cdn.example/b.mpd#x",
      "https://cdn.example/manifest", "https://cdn.example/playlist"]);
    for (const item of Object.values(items)) {
      assert.equal(item.kind, "playlist");
      assert.equal(item.size, 0);
      assert.equal(item.seenAt, 5000);
    }
    assert.equal(items["https://cdn.example/playlist"].type, "application/vnd.apple.mpegurl");
    assert.deepEqual(env.env.calls.badgeText.at(-1), { tabId: 7, text: "4" });
    assert.deepEqual(env.env.calls.badgeColor.at(-1), { tabId: 7, color: "#2563eb" });
  });

  test("segments are not listed but are counted on the most recent playlist", async () => {
    const env = setup();
    // No playlist yet: nothing to record on.
    await receive(env, { url: "https://cdn.example/seg0.ts", responseHeaders: [{ name: "content-length", value: "1000" }] });
    assert.deepEqual(tabItems(env.session), {});

    env.session.put("tab:7", {
      "https://cdn.example/old.m3u8": { url: "https://cdn.example/old.m3u8", kind: "playlist", seenAt: 1 },
      "https://cdn.example/new.m3u8": { url: "https://cdn.example/new.m3u8", kind: "playlist", seenAt: 2 },
      "https://cdn.example/unseen.m3u8": { url: "https://cdn.example/unseen.m3u8", kind: "playlist" },
      "https://cdn.example/v.mp4": { url: "https://cdn.example/v.mp4", kind: "video", seenAt: 9 },
    });
    await receive(env, { url: "https://cdn.example/seg1.m4s", responseHeaders: [{ name: "content-length", value: "100" }] });
    await receive(env, { url: "https://cdn.example/seg2.TS?x", responseHeaders: [{ name: "content-range", value: "bytes 0-9/250" }] });
    await receive(env, { url: "https://cdn.example/seg3", responseHeaders: [
      { name: "content-type", value: "video/MP2T" }, { name: "content-length", value: "50" }] });
    await receive(env, { url: "https://cdn.example/seg4", responseHeaders: [
      { name: "content-type", value: "video/mpegts" }, { name: "content-range", value: "bytes 0-9/*" }, { name: "content-length", value: "7" }] });
    await receive(env, { url: "https://cdn.example/seg1.m4s", responseHeaders: [{ name: "content-length", value: "100" }] }); // repeat
    await receive(env, { url: "https://cdn.example/seg5.m4s" }); // unknown size: not counted
    const items = tabItems(env.session);
    assert.deepEqual(items["https://cdn.example/new.m3u8"].observedSegmentUrls, ["https://cdn.example/seg1.m4s",
      "https://cdn.example/seg2.TS?x", "https://cdn.example/seg3", "https://cdn.example/seg4"]);
    assert.equal(items["https://cdn.example/new.m3u8"].observedBytes, 100 + 250 + 50 + 7);
    assert.equal(items["https://cdn.example/old.m3u8"].observedSegmentUrls, undefined);
    assert.equal(Object.keys(items).length, 4, "segments are not added to the list");
  });

  test("stops recording segments after 30", async () => {
    const env = setup();
    const seen = Array.from({ length: 30 }, (_, i) => `https://cdn.example/s${i}.ts`);
    env.session.put("tab:7", { p: { url: "p", kind: "playlist", seenAt: 1, observedSegmentUrls: seen, observedBytes: 30 } });
    await receive(env, { url: "https://cdn.example/s99.ts", responseHeaders: [{ name: "content-length", value: "1" }] });
    assert.equal(tabItems(env.session).p.observedSegmentUrls.length, 30);
    assert.equal(tabItems(env.session).p.observedBytes, 30);
  });

  test("ignores responses that are not media", async () => {
    const env = setup({ fetch: bodyFetch(ftyp) });
    await receive(env, { url: "https://site.example/app.js", responseHeaders: [{ name: "content-type", value: "text/javascript" }] });
    await receive(env, { url: "https://site.example/main.ts", responseHeaders: [{ name: "content-type", value: "text/plain" }] });
    await receive(env, { url: "https://site.example/page" });
    assert.deepEqual(tabItems(env.session), {});
  });

  test("ignores small files but keeps files of unknown size", async () => {
    const env = setup({ fetch: bodyFetch(ftyp) });
    await receive(env, { url: "https://cdn.example/tiny.mp4", responseHeaders: [{ name: "content-length", value: String(50 * 1024 - 1) }] });
    await receive(env, { url: "https://cdn.example/edge.mp4", responseHeaders: [{ name: "content-length", value: String(50 * 1024) }] });
    await receive(env, { url: "https://cdn.example/unknown.mp4" });
    await receive(env, { url: "https://cdn.example/bad-range.mp4", responseHeaders: [
      { name: "content-range", value: "bytes 0-1/abc" }, { name: "content-length", value: "10" }] });
    const items = tabItems(env.session);
    assert.deepEqual(Object.keys(items).sort(), ["https://cdn.example/bad-range.mp4", "https://cdn.example/edge.mp4",
      "https://cdn.example/unknown.mp4"]);
    assert.equal(items["https://cdn.example/edge.mp4"].size, 50 * 1024);
    assert.equal(items["https://cdn.example/unknown.mp4"].size, 0);
  });

  test("lists video and audio by content type or file extension", async () => {
    const env = setup({ fetch: bodyFetch(ftyp) });
    env.chrome.webRequest.onBeforeSendHeaders.fire({ requestId: "v", tabId: 7, method: "GET",
      requestHeaders: [{ name: "Referer", value: "https://site.example/w" }] });
    await receive(env, { requestId: "v", url: "https://cdn.example/stream", responseHeaders: [
      { name: "Content-Type", value: "video/webm" }, { name: "Content-Range", value: "bytes 0-99/900000" }] });
    await receive(env, { url: "https://cdn.example/song", responseHeaders: [{ name: "content-type", value: "audio/mpeg" }] });
    await receive(env, { url: "https://cdn.example/file.FLAC?dl=1", responseHeaders: [{ name: "content-type", value: "application/octet-stream" }] });
    const items = tabItems(env.session);
    assert.deepEqual(items["https://cdn.example/stream"], { url: "https://cdn.example/stream", kind: "video",
      type: "video/webm", size: 900000, headers: { referer: "https://site.example/w" }, referer: "https://site.example/w" });
    assert.equal(items["https://cdn.example/song"].kind, "audio");
    assert.equal(items["https://cdn.example/file.FLAC?dl=1"].kind, "video", "kind comes from the type, not the extension");
    assert.equal(items["https://cdn.example/file.FLAC?dl=1"].referer, "https://site.example");
  });
});

describe("stream-piece probing", () => {
  const cases = [
    ["fragmented MP4 'moof'", box("moof"), false],
    ["fragmented MP4 'styp'", box("styp"), false],
    ["fragmented MP4 'sidx'", box("sidx"), false],
    ["bare WebM cluster", [0x1f, 0x43, 0xb6, 0x75, 0, 0, 0, 0], false],
    ["MPEG-TS packets", Object.assign(new Array(189).fill(0), { 0: 0x47, 188: 0x47 }), false],
    ["a single TS sync byte is not enough", Object.assign(new Array(189).fill(0), { 0: 0x47 }), true],
    ["188 bytes of TS-looking data", Object.assign(new Array(188).fill(0), { 0: 0x47 }), true],
    ["a playable MP4 ('ftyp')", ftyp, true],
    ["a WebM header (EBML)", [0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0], true],
  ];
  for (const [name, bytes, listed] of cases) {
    test(`${name} is ${listed ? "listed" : "left out"}`, async () => {
      const env = setup({ fetch: bodyFetch(bytes) });
      await receive(env, { url: "https://cdn.example/x.mp4" });
      assert.equal(Boolean(tabItems(env.session)["https://cdn.example/x.mp4"]), listed);
    });
  }

  test("probe fetches only the first 400 bytes, without cookies or redirects, then aborts", async () => {
    const fetch = bodyFetch(ftyp);
    const env = setup({ fetch });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    assert.equal(fetch.log.length, 1);
    const { url, options } = fetch.log[0];
    assert.equal(url, "https://cdn.example/x.mp4");
    assert.deepEqual({ ...options.headers }, { Range: "bytes=0-399" });
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "manual");
    assert.equal(options.signal.aborted, true);
  });

  test("verdicts are cached per URL", async () => {
    const fetch = bodyFetch(box("moof"));
    const env = setup({ fetch });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    await receive(env, { url: "https://cdn.example/x.mp4", tabId: 8 });
    assert.equal(fetch.log.length, 1);
    assert.deepEqual(tabItems(env.session, 8), {});
  });

  test("an error response keeps the file listed and is not cached", async () => {
    const fetch = bodyFetch(box("moof"), { ok: false });
    const env = setup({ fetch });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    assert.ok(tabItems(env.session)["https://cdn.example/x.mp4"]);
    assert.equal(fetch.log.length, 2);
  });

  test("an empty body or a failed fetch keeps the file listed (and is cached)", async () => {
    const empty = bodyFetch(null);
    let env = setup({ fetch: empty });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    assert.ok(tabItems(env.session)["https://cdn.example/x.mp4"]);

    let calls = 0;
    env = setup({ fetch: async () => {
      calls++;
      throw new TypeError("Failed to fetch");
    } });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    await receive(env, { url: "https://cdn.example/x.mp4" });
    assert.ok(tabItems(env.session)["https://cdn.example/x.mp4"]);
    assert.equal(calls, 1);
  });

  test("a public page cannot make the extension probe a local-network address", async () => {
    const fetch = bodyFetch(box("moof"));
    const env = setup({ fetch });
    await receive(env, { url: "http://192.168.1.10/v.mp4", initiator: "https://evil.example" });
    assert.equal(fetch.log.length, 0);
    assert.ok(tabItems(env.session)["http://192.168.1.10/v.mp4"], "listed unprobed");
    // A private page may probe a private address.
    await receive(env, { url: "http://192.168.1.10/w.mp4", initiator: "http://192.168.1.2" });
    assert.equal(fetch.log.length, 1);
  });

  test("the verdict cache is cleared once it holds more than 2000 URLs", async () => {
    const fetch = bodyFetch(ftyp);
    const env = setup({ fetch });
    for (let i = 0; i <= 2001; i++) await env.ctx.isPieceOfStream(`https://cdn.example/${i}.mp4`, "");
    assert.equal(fetch.log.length, 2002);
    await env.ctx.isPieceOfStream("https://cdn.example/2001.mp4", ""); // cached after the clear
    assert.equal(fetch.log.length, 2002);
    await env.ctx.isPieceOfStream("https://cdn.example/0.mp4", ""); // dropped by the clear
    assert.equal(fetch.log.length, 2003);
  });
});

describe("per-tab list", () => {
  test("merging keeps the strongest kind and the known size", async () => {
    const env = setup();
    await env.ctx.addItem(7, { url: "u1", kind: "playlist", size: 0 });
    await env.ctx.addItem(7, { url: "u1", kind: "video", size: 0, title: "t" });
    await env.ctx.addItem(7, { url: "u2", kind: "segment", size: 10 });
    await env.ctx.addItem(7, { url: "u2", kind: "video", size: 0 });
    await env.ctx.addItem(7, { url: "u3", kind: "video", size: 5 });
    await env.ctx.addItem(7, { url: "u3", kind: "segment" });
    await env.ctx.addItem(7, { url: "u4", kind: "audio" });
    const items = tabItems(env.session);
    assert.deepEqual(items.u1, { url: "u1", kind: "playlist", size: 0, title: "t" });
    assert.deepEqual(items.u2, { url: "u2", kind: "segment", size: 10 });
    assert.deepEqual(items.u3, { url: "u3", kind: "segment", size: 5 });
    assert.deepEqual(items.u4, { url: "u4", kind: "audio", size: 0 });
  });

  test("items from outside any tab are ignored", async () => {
    const env = setup();
    await env.ctx.addItem(-1, { url: "u", kind: "video" });
    assert.equal(env.session.data.size, 0);
  });

  test("addChecked leaves out items already known to be segments", async () => {
    const env = setup();
    await env.ctx.addChecked(7, { url: "https://cdn.example/x.mp4", kind: "segment" });
    assert.deepEqual(tabItems(env.session), {});
  });

  test("badge errors are swallowed", async () => {
    const env = setup();
    let failures = 0;
    env.chrome.action.setBadgeText = async () => {
      failures++;
      throw new Error("No tab with id");
    };
    env.chrome.action.setBadgeBackgroundColor = env.chrome.action.setBadgeText;
    await env.ctx.addItem(7, { url: "u", kind: "playlist" });
    await env.ctx.clearTab(7);
    await flush();
    assert.equal(failures, 3);
  });

  test("a top-level navigation clears the tab's list and badge", async () => {
    const env = setup();
    await env.ctx.addItem(7, { url: "u", kind: "playlist" });
    const { onBeforeRequest } = env.chrome.webRequest;
    assert.deepEqual(onBeforeRequest.listeners[0].args, [{ urls: ["<all_urls>"], types: ["main_frame"] }]);
    onBeforeRequest.fire({ tabId: -1 });
    await flush();
    assert.ok(env.session.peek("tab:7"));
    onBeforeRequest.fire({ tabId: 7 });
    await flush();
    assert.equal(env.session.peek("tab:7"), undefined);
    assert.deepEqual(env.env.calls.badgeText.at(-1), { tabId: 7, text: "" });
  });

  test("closing a tab clears its list", async () => {
    const env = setup();
    await env.ctx.addItem(3, { url: "u", kind: "playlist" });
    env.chrome.tabs.onRemoved.fire(3, { windowId: 1 });
    await flush();
    assert.equal(env.session.peek("tab:3"), undefined);
  });
});

describe('"found" message from content scripts', () => {
  test("adds valid http(s) items with sanitized kind, title and the page as referer", async () => {
    const fetch = bodyFetch(ftyp);
    const env = setup({ fetch });
    const reply = await env.send({ type: "found", title: "x".repeat(400), items: [
      { url: "https://cdn.example/a.mp4", kind: "audio" },
      { url: "https://cdn.example/b.m3u8", kind: "video" },
      { url: "https://cdn.example/c", kind: "playlist" },
      { url: "https://cdn.example/d.webm", kind: "exe" },
      { url: "javascript:alert(1)", kind: "video" },
      { url: "blob:https://site.example/1", kind: "video" },
      { url: 42 },
      null,
      { url: "http://10.0.0.1/private.mp4", kind: "video" },
    ] }, senders.page(7));
    assert.deepEqual(reply, { ok: true });
    const items = tabItems(env.session);
    assert.deepEqual(Object.keys(items).sort(), ["https://cdn.example/a.mp4", "https://cdn.example/b.m3u8",
      "https://cdn.example/c", "https://cdn.example/d.webm"]);
    assert.equal(items["https://cdn.example/a.mp4"].kind, "audio");
    assert.equal(items["https://cdn.example/b.m3u8"].kind, "playlist", "manifest URL wins");
    assert.equal(items["https://cdn.example/c"].kind, "playlist");
    assert.equal(items["https://cdn.example/d.webm"].kind, "video");
    assert.equal(items["https://cdn.example/a.mp4"].title.length, 300);
    assert.equal(items["https://cdn.example/a.mp4"].referer, "https://site.example/watch");
    assert.equal(fetch.log.length, 2, "only non-playlists are probed");
  });

  test("handles a missing item list and title, and caps the list at 200", async () => {
    const env = setup({ fetch: bodyFetch(ftyp) });
    assert.deepEqual(await env.send({ type: "found", items: "nope" }, senders.page(7)), { ok: true });
    assert.deepEqual(tabItems(env.session), {});
    const items = Array.from({ length: 250 }, (_, i) => ({ url: `https://cdn.example/${i}.m3u8`, kind: "playlist" }));
    await env.send({ type: "found", items }, senders.page(7));
    const stored = tabItems(env.session);
    assert.equal(Object.keys(stored).length, 200);
    assert.equal(stored["https://cdn.example/0.m3u8"].title, "");
  });

  test('"found" from an extension page is ignored', async () => {
    const env = setup();
    const reply = await env.send({ type: "found", items: [{ url: "https://cdn.example/a.m3u8" }] }, senders.popup);
    assert.equal(reply, NO_RESPONSE);
    assert.equal(env.session.data.size, 0);
  });
});
