// The engine follows redirects inside fetch(), where the extension cannot see the target, so a public
// stream server could redirect it to a local address (http://192.168.1.1/...) and the request went out
// before the after-the-fact check in fetchBytes threw. The fix is a set of declarativeNetRequest block
// rules built from PRIVATE_URL_CONDITIONS, which Chrome applies to every redirect hop. This checks that
// the conditions, matched the way Chrome matches them, block every URL isPrivateHost calls local.
import { test } from "node:test";
import assert from "node:assert/strict";
import "../../engine/hosts.js";

const { PRIVATE_URL_CONDITIONS, isPrivateHost } = globalThis;

// Chrome's matching, for the two condition kinds used: regexFilter (case-insensitive by default) against
// the whole URL, requestDomains against the host and every host above it.
function blocked(href) {
  const host = new URL(href).hostname;
  return PRIVATE_URL_CONDITIONS.some((condition) => (condition.regexFilter
    ? new RegExp(condition.regexFilter, "i").test(href)
    : condition.requestDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))));
}

// Broader than isPrivateHost on purpose: these are always blocked.
const alwaysBlocked = (url) => url.hostname.startsWith("[") || url.username || url.password || url.hostname.endsWith(".");

const hosts = [
  // local
  "localhost", "router", "nas", "127.0.0.1", "127.1.2.3", "0.0.0.0", "10.0.0.1", "10.255.255.255",
  "169.254.169.254", "172.16.0.1", "172.31.255.1", "192.168.1.1", "192.0.0.8", "100.64.0.1", "100.127.0.1",
  "198.18.0.1", "198.19.255.1", "224.0.0.1", "239.1.1.1", "255.255.255.255", "2130706433", "0x7f.1",
  "0177.0.0.1", "fritz.box", "nas.lan", "printer.local", "x.home.arpa", "a.b.internal", "my.localdomain",
  "LOCALHOST", "Printer.Local", "printer.local.", "router.", "192.168.1.1.",
  // public
  "example.com", "cdn.example", "8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1",
  "100.63.0.1", "100.128.0.1", "198.17.0.1", "198.20.0.1", "169.253.0.1", "11.0.0.1", "223.255.255.1",
  "127.0.0.1.nip.io", "10.0.0.1.example.com", "local.example.com", "localhost.example", "boxes.com",
  "lan.example", "example.lanparty", "xn--lan-xyz.com", "example.com.",
];

for (const host of hosts) {
  for (const form of [`http://${host}/v.m3u8`, `https://${host}:8443/a/b?c=d`, `http://user:pw@${host}/`,
    `http://${host}?q`, `https://${host}#f`]) {
    const url = new URL(form);
    test(url.href, () => {
      const local = isPrivateHost(url.hostname);
      if (local || alwaysBlocked(url)) assert.equal(blocked(url.href), true, `${url.hostname} must be blocked`);
      else assert.equal(blocked(url.href), false, `${url.hostname} must not be blocked`);
    });
  }
}

test("every IPv6 literal is blocked, including the public ones mayFetch would allow", () => {
  for (const host of ["[::1]", "[::]", "[fe80::1]", "[fc00::1]", "[::ffff:127.0.0.1]", "[::127.0.0.1]",
    "[64:ff9b::a00:1]", "[2002:c0a8:101::]", "[2001:4860:4860::8888]"]) {
    assert.ok(blocked(new URL(`http://${host}:8080/x`).href), host);
  }
});

test("a public URL whose path, query or fragment names a local address is not blocked", () => {
  for (const url of ["https://cdn.example/127.0.0.1/a.ts", "https://cdn.example/?u=http://localhost/",
    "https://cdn.example/@192.168.1.1", "https://cdn.example:443/x#http://10.0.0.1/", "https://cdn.example/a./b",
    "https://cdn.example/x?y=a.local"]) {
    assert.equal(blocked(new URL(url).href), false, url);
  }
});

test("only http(s) URLs are matched by the patterns", () => {
  for (const condition of PRIVATE_URL_CONDITIONS.filter((c) => c.regexFilter)) {
    assert.equal(new RegExp(condition.regexFilter, "i").test("ws://localhost/"), false);
    assert.equal(new RegExp(condition.regexFilter, "i").test("blob:chrome-extension://abc/123"), false);
  }
});

test("the patterns stay within RE2 syntax: no lookaround or backreferences", () => {
  // Chrome's own memory limit is checked by isRegexSupported in the end-to-end test.
  for (const condition of PRIVATE_URL_CONDITIONS.filter((c) => c.regexFilter)) {
    assert.doesNotMatch(condition.regexFilter, /\(\?[=!<]|\\[1-9]/);
  }
});
