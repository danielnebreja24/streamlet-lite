// The private-address rules in engine/hosts.js: first the cases from the original test/hosts.test.mjs
// (fed through new URL() as the extension does), then the remaining branches on raw hostnames.
import test from "node:test";
import assert from "node:assert/strict";
import { loadScript } from "../helpers/load-script.mjs";
import "../../engine/hosts.js";

const { isPrivateHost, isPrivatePage, mayFetch } = globalThis;
const host = (url) => new URL(url).hostname;

const privateUrls = [
  "http://localhost/", "http://localhost./", "http://LOCALHOST/", "http://foo.localhost/", "http://printer.local/",
  "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/",
  "http://10.0.0.5/", "http://172.20.1.1/", "http://192.168.1.1/", "http://169.254.169.254/", "http://100.64.0.1/",
  "http://198.18.0.1/", "http://0.0.0.0/", "http://224.0.0.1/", "http://255.255.255.255/",
  "http://[::1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:a00:1]/",
  "http://[64:ff9b::7f00:1]/", "http://[64:ff9b::c0a8:101]/", "http://[2002:7f00:1::]/", "http://[fc00::1]/",
  "http://[fd12:3456::1]/", "http://[fe80::1]/", "http://[ff02::1]/", "http://[0:0:0:0:0:0:0:1]/",
  "http://router/", "http://nas./", "http://printer.lan/", "http://wiki.corp/", "http://fritz.box/",
  "http://server.localdomain/", "http://files.home/",
];
const publicUrls = [
  "https://example.com/", "https://cdn.example.net/a.m3u8", "http://8.8.8.8/", "http://172.32.0.1/",
  "http://[2606:4700::1111]/", "http://[::ffff:808:808]/", "http://[64:ff9b::808:808]/", "http://192.169.1.1/",
  "https://local.example.com/", "https://localhost.example.com/",
];
const rules = [
  ["http://192.168.1.1/x.m3u8", "https://example.com/watch", false, "public page -> LAN"],
  ["http://192.168.1.1/x.m3u8", "http://192.168.1.10/", true, "LAN page -> LAN"],
  ["https://cdn.example.com/x.m3u8", "https://example.com/", true, "public -> public"],
  ["http://127.0.0.1/x", undefined, false, "no page -> loopback"],
  ["not a url", "https://example.com/", false, "invalid URL"],
  ["http://192.168.1.1/x", "", false, "empty page URL"],
  ["http://192.168.1.1/x", "file:///Users/me/page.html", false, "file: page"],
  ["http://192.168.1.1/x", "chrome-extension://abc/popup.html", false, "extension page"],
  ["http://192.168.1.1/x", "about:blank", false, "blank page"],
  ["http://192.168.1.1/x", "https://evil.box/", false, ".box page (public TLD)"],
  ["http://192.168.1.1/x", "http://ai/", false, "single-label page (could be a public TLD)"],
  ["http://192.168.1.1/x", "https://intranet.corp/", false, "non-reserved suffix page"],
  ["http://192.168.1.1/x", "http://nas.local/", true, ".local page"],
  ["http://[fd00::5]/x", "http://[fd00::1]/", true, "IPv6 ULA page"],
  ["http://10.0.0.2/x", "http://localhost:8080/", true, "localhost page"],
];

for (const url of privateUrls) {
  test(`private: ${url}`, () => assert.equal(isPrivateHost(host(url)), true, host(url)));
}
for (const url of publicUrls) {
  test(`public: ${url}`, () => assert.equal(isPrivateHost(host(url)), false, host(url)));
}
for (const [url, page, expected, label] of rules) {
  test(`mayFetch ${label}`, () => assert.equal(mayFetch(url, page), expected));
}

test("isPrivateHost: empty or missing hostnames count as private", () => {
  assert.equal(isPrivateHost(""), true);
  assert.equal(isPrivateHost(null), true);
  assert.equal(isPrivateHost(undefined), true);
  assert.equal(isPrivateHost("..."), true); // only trailing dots
});

test("isPrivateHost: brackets, case and trailing dots are normalised", () => {
  assert.equal(isPrivateHost("[::1]"), true);
  assert.equal(isPrivateHost("Example.COM."), false);
  assert.equal(isPrivateHost("NAS.LAN.."), true);
});

test("isPrivateHost: every LAN suffix, exact and as a parent", () => {
  for (const suffix of ["localhost", "local", "internal", "home.arpa", "lan", "home", "corp", "intranet",
    "localdomain", "private", "box", "router"]) {
    assert.equal(isPrivateHost(`device.${suffix}`), true, suffix);
    assert.equal(isPrivateHost(suffix), true, suffix);
  }
  assert.equal(isPrivateHost("mybox.com"), false); // suffix must be a whole label
});

test("isPrivateHost: IPv4 ranges and their edges", () => {
  const cases = {
    "0.1.2.3": true, "9.255.255.255": false, "10.255.0.1": true, "11.0.0.1": false, "126.0.0.1": false,
    "127.255.0.1": true, "169.254.0.1": true, "169.253.0.1": false, "172.15.0.1": false, "172.16.0.1": true,
    "172.31.255.255": true, "172.32.0.1": false, "192.168.0.1": true, "192.167.0.1": false,
    "100.63.0.1": false, "100.64.0.1": true, "100.127.0.1": true, "100.128.0.1": false,
    "198.17.0.1": false, "198.18.0.1": true, "198.19.0.1": true, "198.20.0.1": false,
    "192.0.0.1": true, "192.0.2.1": true, "192.1.0.1": false, "223.255.255.255": false, "224.0.0.1": true,
    "240.0.0.1": true,
  };
  for (const [address, expected] of Object.entries(cases)) assert.equal(isPrivateHost(address), expected, address);
});

test("isPrivateHost: IPv6 special ranges", () => {
  const cases = {
    "::": true, "::1": true, "::2": true, // unspecified, loopback and the rest of ::/96 with a zero top half
    "::ffff:10.0.0.1": true, "::ffff:8.8.8.8": false, "::ffff:c0a8:1": true,
    "64:ff9b::10.0.0.1": true, "64:ff9b::8.8.8.8": false,
    "64:ff9b:1::7f00:1": false, // the local-use NAT64 prefix is not the well-known one
    "2002:c0a8:101::1": true, "2002:808:808::1": false,
    "fc00::": true, "fdff:ffff::1": true, "fe80::abcd": true, "febf::1": true, "fec0::1": false,
    "ff00::1": true, "2001:db8::1": false, "1:2:3:4:5:6:7:8": false,
  };
  for (const [address, expected] of Object.entries(cases)) assert.equal(isPrivateHost(address), expected, address);
});

test("isPrivateHost: malformed IPv6-looking hosts are not treated as IPv6 (so public)", () => {
  for (const address of [
    "1::2::3", // two "::"
    "1:2:3:4:5:6:7:8:9", // too many groups
    "1:2:3", // too few groups without "::"
    "zz::1", // not hex
    "10000::1", // group above 0xffff
  ]) {
    assert.equal(isPrivateHost(address), false, address);
  }
});

test("isPrivateHost: a name with a dot that is not an IP or LAN name is public", () => {
  assert.equal(isPrivateHost("cdn.example.com"), false);
  assert.equal(isPrivateHost("1.2.3"), false); // not four parts, no colon
});

test("isPrivatePage: only reserved names and literal private IPs count", () => {
  assert.equal(isPrivatePage(""), false);
  assert.equal(isPrivatePage(null), false);
  assert.equal(isPrivatePage("localhost"), true);
  assert.equal(isPrivatePage("app.localhost."), true);
  assert.equal(isPrivatePage("nas.local"), true);
  assert.equal(isPrivatePage("db.internal"), true);
  assert.equal(isPrivatePage("printer.home.arpa"), true);
  assert.equal(isPrivatePage("192.168.1.5"), true);
  assert.equal(isPrivatePage("[fe80::1]"), true);
  assert.equal(isPrivatePage("8.8.8.8"), false);
  assert.equal(isPrivatePage("[2606:4700::1111]"), false);
  for (const name of ["fritz.box", "nas.lan", "wiki.corp", "router", "ai", "example.com"]) {
    assert.equal(isPrivatePage(name), false, name);
  }
});

test("mayFetch: public targets are allowed from any page, even a malformed one", () => {
  assert.equal(mayFetch("https://cdn.example.com/a", undefined), true);
  assert.equal(mayFetch("https://cdn.example.com/a", "not a url"), true);
});

test("mayFetch: private targets need an http(s) page on a private host", () => {
  assert.equal(mayFetch("http://10.0.0.1/a", "not a url"), false);
  assert.equal(mayFetch("http://10.0.0.1/a", "ftp://192.168.1.1/"), false);
  assert.equal(mayFetch("http://10.0.0.1/a", "https://192.168.1.1/"), true);
  assert.equal(mayFetch("http://10.0.0.1/a", "http://[::1]:8000/"), true);
});

test("hosts.js also works as a classic script (importScripts in the worker)", () => {
  const context = loadScript("engine/hosts.js");
  assert.equal(typeof context.isPrivateHost, "function");
  assert.equal(context.isPrivateHost("fritz.box"), true);
  assert.equal(context.isPrivatePage("fritz.box"), false);
  assert.equal(context.mayFetch("http://192.168.1.1/x", "https://example.com/"), false);
  assert.equal(context.mayFetch("http://192.168.1.1/x", "http://nas.local/"), true);
});

test("IPv4-compatible ::a.b.c.d is judged by its embedded IPv4", () => {
  // new URL() writes http://[::127.0.0.1]/ as [::7f00:1]: the last two groups hold the IPv4 address.
  assert.equal(isPrivateHost(host("http://[::127.0.0.1]/")), true);
  assert.equal(isPrivateHost(host("http://[::10.0.0.1]/")), true);
  assert.equal(isPrivateHost(host("http://[::192.168.1.1]/")), true);
  assert.equal(isPrivateHost(host("http://[::8.8.8.8]/")), false);
  assert.equal(mayFetch("http://[::127.0.0.1]/x", "https://example.com/"), false);
});
