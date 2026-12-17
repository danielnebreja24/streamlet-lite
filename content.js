// Finds <video>/<audio> sources and direct media links, reports them to the
// background worker, and shows a small download button over hovered videos.

(() => {
  if (window.__streamlet) return;
  window.__streamlet = true;

  const MEDIA_EXT =
    /\.(mp4|m4v|webm|mkv|mov|avi|wmv|flv|f4v|3gp|3g2|mpg|mpeg|mpe|m2ts|mts|ogv|asf|mp3|m4a|m4b|aac|wav|flac|ogg|oga|opus|weba|wma|aif|aiff|mka|amr)(?:$|[?#])/i;
  const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|wav|flac|ogg|oga|opus|weba|wma|aif|aiff|mka|amr)(?:$|[?#])/i;
  const MANIFEST_EXT = /\.(m3u8|mpd)(?:$|[?#])/i;
  const reported = new Set();

  const absolute = (value) => {
    try {
      const url = new URL(value, location.href);
      return /^https?:$/.test(url.protocol) ? url.href : null; // skips blob: and data:
    } catch {
      return null;
    }
  };

  function sourcesOf(el) {
    const urls = [el.currentSrc, el.src, ...[...el.querySelectorAll("source")].map((s) => s.src)];
    return [...new Set(urls.map((u) => u && absolute(u)).filter(Boolean))];
  }

  function scan() {
    const items = [];
    const add = (url, kind) => {
      if (!url || reported.has(url)) return;
      reported.add(url);
      items.push({ url, kind });
    };
    for (const el of document.querySelectorAll("video, audio")) {
      const kind = el.tagName === "AUDIO" ? "audio" : "video";
      sourcesOf(el).forEach((url) => add(url, kind));
    }
    for (const a of document.querySelectorAll("a[href]")) {
      const url = absolute(a.getAttribute("href"));
      if (url && (MEDIA_EXT.test(url) || MANIFEST_EXT.test(url))) {
        add(url, MANIFEST_EXT.test(url) ? "playlist" : AUDIO_EXT.test(url) ? "audio" : "video");
      }
    }
    if (items.length) {
      chrome.runtime.sendMessage({ type: "found", items, title: document.title }).catch(() => {});
    }
  }

  let timer;
  const scheduleScan = () => {
    clearTimeout(timer);
    timer = setTimeout(scan, 400);
  };
  new MutationObserver(scheduleScan).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "href"],
  });
  document.addEventListener("loadedmetadata", scheduleScan, true);
  scan();

  // --- hover button -------------------------------------------------------
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;display:none;";
  const root = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `
    button { all: initial; font: 600 12px/1 system-ui, sans-serif; color: #fff; background: #2563eb;
      padding: 7px 10px; border-radius: 8px; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.35); }
    button:hover { background: #1d4ed8; }`;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Download";
  root.append(style, button);
  document.documentElement.appendChild(host);

  let current = null;
  let hideTimer;

  function show(video) {
    const url = sourcesOf(video)[0];
    clearTimeout(hideTimer);
    current = { video, url };
    const rect = video.getBoundingClientRect();
    if (rect.width < 160 || rect.height < 90) return;
    host.style.display = "block";
    host.style.top = `${Math.max(rect.top, 0) + 8}px`;
    host.style.left = `${Math.min(rect.right, innerWidth) - 100}px`;
    button.textContent = "Save video";
  }

  const hideSoon = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => (host.style.display = "none"), 600);
  };

  document.addEventListener(
    "mouseover",
    (event) => {
      const video = event.target instanceof Element ? event.target.closest("video") : null;
      if (video) show(video);
    },
    true
  );
  document.addEventListener(
    "mouseout",
    (event) => {
      if (event.target instanceof Element && event.target.closest("video")) hideSoon();
    },
    true
  );
  host.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  host.addEventListener("mouseleave", hideSoon);

  button.addEventListener("click", async () => {
    if (!current) return;
    button.textContent = "Starting…";
    const reply = await chrome.runtime
      .sendMessage({ type: "downloadBest", fallbackUrl: current.url, title: document.title,
        referer: location.href })
      .catch(() => null);
    button.textContent = reply?.ok ? "Saving in background ✓" : "Play video first";
    button.title = reply?.error || "Open Streamlet to see progress.";
  });
})();
