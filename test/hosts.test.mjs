// node hosts.test.mjs — the private-address check, fed through new URL() as the extension does.
import "../engine/hosts.js";

const host = (url) => new URL(url).hostname;
const privateUrls = [
  "http://localhost/", "http://localhost./", "http://LOCALHOST/", "http://foo.localhost/", "http://printer.local/",
  "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/",
  "http://10.0.0.5/", "http://172.20.1.1/", "http://192.168.1.1/", "http://169.254.169.254/", "http://100.64.0.1/",
  "http://198.18.0.1/", "http://0.0.0.0/", "http://224.0.0.1/", "http://255.255.255.255/",
  "http://[::1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:a00:1]/",
  "http://[64:ff9b::7f00:1]/", "http://[64:ff9b::c0a8:101]/", "http://[2002:7f00:1::]/", "http://[fc00::1]/",
  "http://[fd12:3456::1]/", "http://[fe80::1]/", "http://[ff02::1]/", "http://[0:0:0:0:0:0:0:1]/",
  "http://router/", "http://nas./", "http://printer.lan/", "http://wiki.corp/",
  "http://server.localdomain/", "http://files.home/",
];
const publicUrls = [
  "https://example.com/", "https://cdn.example.net/a.m3u8", "http://8.8.8.8/", "http://172.32.0.1/",
  "http://[2606:4700::1111]/", "http://[::ffff:808:808]/", "http://[64:ff9b::808:808]/", "http://192.169.1.1/",
  "https://local.example.com/", "https://localhost.example.com/", "https://evil.box/",
];

let failed = 0;
for (const url of privateUrls) {
  if (!isPrivateHost(host(url))) { console.log(`FAIL should be private: ${url} (${host(url)})`); failed++; }
}
for (const url of publicUrls) {
  if (isPrivateHost(host(url))) { console.log(`FAIL should be public: ${url} (${host(url)})`); failed++; }
}
const rules = [
  [mayFetch("http://192.168.1.1/x.m3u8", "https://example.com/watch"), false, "public page -> LAN"],
  [mayFetch("http://192.168.1.1/x.m3u8", "http://192.168.1.10/"), true, "LAN page -> LAN"],
  [mayFetch("https://cdn.example.com/x.m3u8", "https://example.com/"), true, "public -> public"],
  [mayFetch("http://127.0.0.1/x", undefined), false, "no page -> loopback"],
  [mayFetch("not a url", "https://example.com/"), false, "invalid URL"],
  [mayFetch("http://192.168.1.1/x", ""), false, "empty page URL"],
  [mayFetch("http://192.168.1.1/x", "file:///Users/me/page.html"), false, "file: page"],
  [mayFetch("http://192.168.1.1/x", "chrome-extension://abc/popup.html"), false, "extension page"],
  [mayFetch("http://192.168.1.1/x", "about:blank"), false, "blank page"],
  [mayFetch("http://192.168.1.1/x", "https://evil.box/"), false, ".box page (public TLD)"],
  [mayFetch("http://192.168.1.1/x", "http://ai/"), false, "single-label page (could be a public TLD)"],
  [mayFetch("http://192.168.1.1/x", "https://intranet.corp/"), false, "non-reserved suffix page"],
  [mayFetch("http://192.168.1.1/x", "http://nas.local/"), true, ".local page"],
  [mayFetch("http://[fd00::5]/x", "http://[fd00::1]/"), true, "IPv6 ULA page"],
  [mayFetch("http://10.0.0.2/x", "http://localhost:8080/"), true, "localhost page"],
];
for (const [actual, expected, label] of rules) {
  if (actual !== expected) { console.log(`FAIL mayFetch ${label}: got ${actual}`); failed++; }
}
console.log(failed ? `${failed} failure(s)` : `PASS ${privateUrls.length + publicUrls.length + rules.length} host checks`);
process.exit(failed ? 1 : 0);
