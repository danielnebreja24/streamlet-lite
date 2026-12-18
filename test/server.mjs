// A tiny static server for the fixtures, plus test pages that request a stream the way a player does.
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const TYPES = {
  ".m3u8": "application/vnd.apple.mpegurl", ".mpd": "application/dash+xml", ".ts": "video/mp2t",
  ".m4s": "video/iso.segment", ".mp4": "video/mp4", ".bin": "application/octet-stream",
};

export function startServer() {
  const log = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    // /slow/<path>: the same file, answered after 400 ms (to cancel a save part-way through)
    if (url.pathname.startsWith("/slow/")) {
      url.pathname = url.pathname.slice(5);
      if (!url.pathname.endsWith(".m3u8")) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    log.push({ path: url.pathname, host: req.headers.host || "", referer: req.headers.referer || "",
      origin: req.headers.origin || "" });
    if (url.pathname.startsWith("/go/")) {
      // /go/<anything>?to=<url>: a redirect, as a stream server or CDN might answer
      res.writeHead(302, { location: url.searchParams.get("to") || "/" }).end();
      return;
    }
    if (url.pathname.startsWith("/page/")) {
      // /page/<name>?src=/hls-ts/master.m3u8 : fetches the playlist like a player would
      const name = url.pathname.slice(6);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>Watch Test Clip ${name} (2026) Online Free on ExampleTV</title>
<body><script>fetch(${JSON.stringify(url.searchParams.get("src"))}).then(r => r.text());</script></body>`);
      return;
    }
    if (url.pathname.startsWith("/protected/")) {
      const referer = req.headers.referer || "";
      if (!referer.startsWith(`http://127.0.0.1:${server.address().port}/page/`)) {
        res.writeHead(403).end("referer required");
        return;
      }
    }
    const path = normalize(join(root, decodeURIComponent(url.pathname)));
    if (!path.startsWith(root) || !existsSync(path) || !statSync(path).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const size = statSync(path).size;
    const type = TYPES[extname(path)] || "application/octet-stream";
    const range = (req.headers.range || "").match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { "content-type": type, "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
      createReadStream(path, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes" });
    createReadStream(path).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve({ server, log, base: `http://127.0.0.1:${server.address().port}` })));
}
