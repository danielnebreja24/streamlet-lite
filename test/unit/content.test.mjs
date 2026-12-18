// content.js: page scanning, reporting to the background worker and the "Save video" hover button.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { loadScript, runIn } from "../helpers/load-script.mjs";
import { createChrome, createClock, deferred, flush } from "../helpers/fake-chrome-ui.mjs";

const PAGE = "https://site.example/watch/page.html";

function setup({ body = "", title = "My Video", onMessage, preset } = {}) {
  const { window, document } = parseHTML(
    `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`);
  // Browsers reflect <video src>/<audio src>; linkedom does not, so mirror the attribute.
  if (!Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "src")) {
    Object.defineProperty(window.HTMLElement.prototype, "src", {
      configurable: true,
      get() { return this.getAttribute("src") || ""; },
    });
  }
  // The hover button lives in a closed shadow root; keep a handle on it so the test can click it.
  const roots = [];
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    roots.push({ host: this, root, init });
    return root;
  };
  // linkedom's window forwards unknown properties to Node's global object, so it would carry
  // window.__streamlet over to the next test; the script gets a window of its own instead.
  const pageWindow = preset ? { __streamlet: true } : {};
  const clock = createClock();
  const fake = createChrome({ onMessage });
  const ctx = loadScript("content.js", {
    window: pageWindow, document, location: { href: PAGE }, innerWidth: 1000,
    Element: window.Element, MutationObserver: window.MutationObserver,
    chrome: fake.chrome, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  window.Element.prototype.attachShadow = attachShadow;
  const ui = roots[0];
  return {
    window, pageWindow, document, clock, ctx, ...fake, roots, ui,
    host: ui?.host,
    button: ui?.root.querySelector("button"),
    found: () => fake.ofType("found"),
  };
}

const fire = (window, target, type) => target.dispatchEvent(new window.Event(type, { bubbles: true }));
const rect = (el, box) => { el.getBoundingClientRect = () => ({ top: 0, left: 0, ...box }); };

test("scans video, audio and <source> elements and reports absolute http(s) URLs once each", () => {
  const { found } = setup({
    body: `
      <video id="v" src="/media/clip.mp4"><source src="clip.webm"><source src="blob:https://x/1"></video>
      <audio src="https://cdn.example/song.mp3"></audio>
      <video src="data:video/mp4;base64,AAAA"></video>
      <video src="http://[broken"></video>`,
  });
  const [message, ...rest] = found();
  assert.equal(rest.length, 0);
  assert.equal(message.title, "My Video");
  assert.deepEqual(message.items, [
    { url: "https://site.example/media/clip.mp4", kind: "video" },
    { url: "https://site.example/watch/clip.webm", kind: "video" },
    { url: "https://cdn.example/song.mp3", kind: "audio" },
  ]);
});

test("de-duplicates currentSrc against src and skips elements without any source", async () => {
  const env = setup({ body: `<video id="b"></video>` });
  assert.equal(env.found().length, 0);
  const video = env.document.createElement("video");
  video.setAttribute("src", "https://cdn.example/a.mp4");
  video.currentSrc = "https://cdn.example/a.mp4";
  env.document.body.append(video);
  await flush();
  await env.clock.advance(400);
  assert.deepEqual(env.found()[0].items, [{ url: "https://cdn.example/a.mp4", kind: "video" }]);
});

test("uses currentSrc when the element has no src attribute", async () => {
  const env = setup({ body: "" });
  assert.equal(env.found().length, 0, "nothing to report on an empty page");
  const video = env.document.createElement("video");
  video.currentSrc = "https://cdn.example/live.m4v";
  env.document.body.append(video);
  await flush();
  await env.clock.advance(400);
  assert.deepEqual(env.found()[0].items, [{ url: "https://cdn.example/live.m4v", kind: "video" }]);
});

test("reports media links by extension and classifies video, audio and playlist", () => {
  const env = setup({
    body: `
      <a href="/files/movie.MKV?token=1">movie</a>
      <a href="https://cdn.example/track.flac#t=10">flac</a>
      <a href="https://cdn.example/stream/master.m3u8">hls</a>
      <a href="manifest.mpd?x">dash</a>
      <a href="https://cdn.example/page.html">page</a>
      <a href="https://cdn.example/mp4.html">not media</a>
      <a href="blob:https://site.example/abc.mp4">blob</a>
      <a href="javascript:void('x.mp4')">js</a>
      <a href="ftp://files.example/a.mp4">ftp</a>
      <a>no href</a>`,
  });
  assert.deepEqual(env.found()[0].items, [
    { url: "https://site.example/files/movie.MKV?token=1", kind: "video" },
    { url: "https://cdn.example/track.flac#t=10", kind: "audio" },
    { url: "https://cdn.example/stream/master.m3u8", kind: "playlist" },
    { url: "https://site.example/watch/manifest.mpd?x", kind: "playlist" },
  ]);
});

test("sends nothing when the page has no media", () => {
  const env = setup({ body: `<p>hello</p><a href="/about">about</a>` });
  assert.equal(env.sent.length, 0);
});

test("a rejected report (no background listener) is swallowed", async () => {
  const env = setup({
    body: `<video src="a.mp4"></video>`,
    onMessage: () => { throw new Error("Receiving end does not exist."); },
  });
  await flush();
  assert.equal(env.found().length, 1);
});

test("DOM changes trigger one debounced rescan that reports only new URLs", async () => {
  const env = setup({ body: `<video src="a.mp4"></video>` });
  assert.equal(env.found().length, 1);
  const link = env.document.createElement("a");
  link.setAttribute("href", "b.mp3");
  env.document.body.append(link);
  await flush();
  await env.clock.advance(200);
  const other = env.document.createElement("a");
  other.setAttribute("href", "c.webm");
  env.document.body.append(other);
  await flush();
  await env.clock.advance(399);
  assert.equal(env.found().length, 1, "debounced: not yet");
  await env.clock.advance(1);
  assert.equal(env.found().length, 2);
  assert.deepEqual(env.found()[1].items, [
    { url: "https://site.example/watch/b.mp3", kind: "audio" },
    { url: "https://site.example/watch/c.webm", kind: "video" },
  ]);

  // An attribute change (src) is observed too; already-reported URLs are not sent again.
  env.document.querySelector("video").setAttribute("src", "a.mp4");
  await flush();
  await env.clock.advance(400);
  assert.equal(env.found().length, 2, "nothing new");
  env.document.querySelector("video").setAttribute("src", "d.mp4");
  await flush();
  await env.clock.advance(400);
  assert.deepEqual(env.found()[2].items, [{ url: "https://site.example/watch/d.mp4", kind: "video" }]);
});

test("loadedmetadata events schedule a rescan", async () => {
  const env = setup({ body: `<video id="v"></video>` });
  const video = env.document.getElementById("v");
  video.currentSrc = "https://cdn.example/after-play.mp4";
  fire(env.window, video, "loadedmetadata");
  await env.clock.advance(400);
  assert.deepEqual(env.found()[0].items, [{ url: "https://cdn.example/after-play.mp4", kind: "video" }]);
});

test("is injected only once per page", () => {
  const env = setup({ body: `<video src="a.mp4"></video>` });
  assert.equal(env.pageWindow.__streamlet, true);
  runIn(env.ctx, "content.js");
  assert.equal(env.found().length, 1);
  assert.equal(env.roots.length, 1);
  assert.equal(env.document.documentElement.children.length, 3, "head, body and one button host");
});

test("does nothing when a previous copy already marked the page", () => {
  const env = setup({ body: `<video src="a.mp4"></video>`, preset: true });
  assert.equal(env.sent.length, 0);
  assert.equal(env.roots.length, 0);
});

test("hover button host is a hidden, closed shadow root on the page", () => {
  const env = setup();
  assert.equal(env.ui.init.mode, "closed");
  assert.equal(env.host.parentNode, env.document.documentElement);
  assert.equal(env.host.style.display, "none");
  assert.equal(env.host.style.position, "fixed");
  assert.equal(env.button.textContent, "Download");
  assert.equal(env.button.type, "button");
});

test("hovering a large video shows 'Save video' near its top-right corner", () => {
  const env = setup({ body: `<video id="v" src="a.mp4"><track></video>` });
  const video = env.document.getElementById("v");
  rect(video, { top: -50, right: 1200, width: 640, height: 360 });
  fire(env.window, video.querySelector("track"), "mouseover");
  assert.equal(env.host.style.display, "block");
  assert.equal(env.host.style.top, "8px");
  assert.equal(env.host.style.left, "900px");
  assert.equal(env.button.textContent, "Save video");

  rect(video, { top: 100, right: 500, width: 400, height: 200 });
  fire(env.window, video, "mouseover");
  assert.equal(env.host.style.top, "108px");
  assert.equal(env.host.style.left, "400px");
});

test("small videos and non-video targets do not show the button", () => {
  const env = setup({ body: `<video id="v" src="a.mp4"></video><p id="p">text</p>` });
  const video = env.document.getElementById("v");
  rect(video, { width: 150, height: 300 });
  fire(env.window, video, "mouseover");
  assert.equal(env.host.style.display, "none");
  rect(video, { width: 300, height: 80 });
  fire(env.window, video, "mouseover");
  assert.equal(env.host.style.display, "none");
  fire(env.window, env.document.getElementById("p"), "mouseover");
  env.document.dispatchEvent(new env.window.Event("mouseover"));
  assert.equal(env.host.style.display, "none");
});

test("leaving the video hides the button after a delay unless the pointer moves onto it", async () => {
  const env = setup({ body: `<video id="v" src="a.mp4"></video><p id="p"></p>` });
  const video = env.document.getElementById("v");
  rect(video, { width: 640, height: 360, right: 640 });
  fire(env.window, video, "mouseover");

  fire(env.window, env.document.getElementById("p"), "mouseout"); // not from a video: ignored
  env.document.dispatchEvent(new env.window.Event("mouseout")); // not an element: ignored
  assert.equal(env.clock.pending(), 0);

  fire(env.window, video, "mouseout");
  await env.clock.advance(300);
  env.host.dispatchEvent(new env.window.Event("mouseenter"));
  await env.clock.advance(1000);
  assert.equal(env.host.style.display, "block", "pointer is on the button");

  env.host.dispatchEvent(new env.window.Event("mouseleave"));
  await env.clock.advance(599);
  assert.equal(env.host.style.display, "block");
  await env.clock.advance(1);
  assert.equal(env.host.style.display, "none");

  // Hovering the video again cancels a pending hide.
  fire(env.window, video, "mouseout");
  fire(env.window, video, "mouseover");
  await env.clock.advance(1000);
  assert.equal(env.host.style.display, "block");
});

test("clicking before any video was hovered sends nothing", async () => {
  const env = setup({ body: `<video src="a.mp4"></video>` });
  env.button.dispatchEvent(new env.window.Event("click"));
  await flush();
  assert.equal(env.ofType("downloadBest").length, 0);
  assert.equal(env.button.textContent, "Download");
});

test("clicking the button asks the background to save the hovered video", async () => {
  const reply = deferred();
  const env = setup({
    body: `<video id="v" src="/v/a.mp4"></video>`,
    title: "Night Train",
    onMessage: (m) => (m.type === "downloadBest" ? reply.promise : undefined),
  });
  const video = env.document.getElementById("v");
  rect(video, { width: 640, height: 360, right: 640 });
  fire(env.window, video, "mouseover");
  env.button.dispatchEvent(new env.window.Event("click"));
  assert.equal(env.button.textContent, "Starting…");
  assert.deepEqual(env.ofType("downloadBest"), [{
    type: "downloadBest", fallbackUrl: "https://site.example/v/a.mp4", title: "Night Train", referer: PAGE,
  }]);
  reply.resolve({ ok: true });
  await flush();
  assert.equal(env.button.textContent, "Saving in background ✓");
  assert.equal(env.button.title, "Open Streamlet to see progress.");
});

test("a refused save tells the user to play the video first and shows the reason", async () => {
  const env = setup({
    body: `<video id="v"></video>`,
    onMessage: (m) => (m.type === "downloadBest" ? { ok: false, error: "No stream seen yet." } : undefined),
  });
  const video = env.document.getElementById("v");
  rect(video, { width: 160, height: 90 });
  fire(env.window, video, "mouseover");
  env.button.dispatchEvent(new env.window.Event("click"));
  await flush();
  assert.equal(env.ofType("downloadBest")[0].fallbackUrl, undefined, "no source known yet");
  assert.equal(env.button.textContent, "Play video first");
  assert.equal(env.button.title, "No stream seen yet.");
});

test("a failed message (worker asleep) falls back to the generic hint", async () => {
  const env = setup({
    body: `<video id="v" src="a.mp4"></video>`,
    onMessage: (m) => { if (m.type === "downloadBest") throw new Error("port closed"); },
  });
  const video = env.document.getElementById("v");
  rect(video, { width: 640, height: 360 });
  fire(env.window, video, "mouseover");
  env.button.dispatchEvent(new env.window.Event("click"));
  await flush();
  assert.equal(env.button.textContent, "Play video first");
  assert.equal(env.button.title, "Open Streamlet to see progress.");
});
