// Pins the local-network guard fixes (commits 8f241ae, 3fcc23b, 620be50, afa2525). Each test is named
// after the hole it closes. Redirect-following by background probes (3fcc23b) lives in background.js
// and is covered by that file's tests.
import test from "node:test";
import assert from "node:assert/strict";
import { checkAllowed, isPrivateHost } from "../../engine/util.js";
import { loadScript } from "../helpers/load-script.mjs";

const { mayFetch, isPrivatePage } = globalThis;
const host = (url) => new URL(url).hostname;
const LAN = "http://192.168.1.1/video.m3u8";

test("8f241ae: the engine and the background worker share one private-address check", () => {
  const worker = loadScript("engine/hosts.js"); // importScripts() path
  for (const url of ["http://fritz.box/", "http://[::ffff:7f00:1]/", "https://example.com/", "http://10.1.1.1/"]) {
    assert.equal(isPrivateHost(host(url)), worker.isPrivateHost(host(url)), url);
  }
  assert.throws(() => checkAllowed(LAN, "https://example.com/"), /local network/);
  assert.equal(worker.mayFetch(LAN, "https://example.com/"), false);
});

test("8f241ae: a trailing dot does not hide a private hostname", () => {
  assert.equal(isPrivateHost(host("http://localhost./")), true);
  assert.equal(isPrivateHost(host("http://127.0.0.1./")), true);
  assert.equal(isPrivateHost(host("http://printer.local../")), true);
});

test("8f241ae: hex-form IPv4-mapped IPv6 loopback is private", () => {
  assert.equal(isPrivateHost(host("http://[::ffff:7f00:1]/")), true);
  assert.equal(isPrivateHost(host("http://[::ffff:127.0.0.1]/")), true);
  assert.equal(isPrivateHost(host("http://[::ffff:c0a8:101]/")), true);
});

test("8f241ae: NAT64 addresses embedding a private IPv4 are private", () => {
  assert.equal(isPrivateHost(host("http://[64:ff9b::7f00:1]/")), true);
  assert.equal(isPrivateHost(host("http://[64:ff9b::192.168.1.1]/")), true);
  assert.equal(isPrivateHost(host("http://[64:ff9b::8.8.8.8]/")), false);
});

test("8f241ae: 6to4 addresses embedding a private IPv4 are private", () => {
  assert.equal(isPrivateHost(host("http://[2002:7f00:1::]/")), true);
  assert.equal(isPrivateHost(host("http://[2002:a00:1::1]/")), true);
  assert.equal(isPrivateHost(host("http://[2002:808:808::]/")), false);
});

test("8f241ae: multicast, broadcast and other reserved ranges are private", () => {
  for (const url of ["http://224.0.0.1/", "http://239.255.255.250/", "http://255.255.255.255/", "http://240.0.0.1/",
    "http://198.18.0.1/", "http://192.0.0.1/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[ff02::1]/"]) {
    assert.equal(isPrivateHost(host(url)), true, url);
  }
});

test("8f241ae: other IPv4 spellings of loopback are private once normalised by new URL()", () => {
  for (const url of ["http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/"]) {
    assert.equal(isPrivateHost(host(url)), true, url);
  }
});

test("3fcc23b: single-label hostnames count as private fetch targets", () => {
  for (const url of ["http://router/", "http://nas/", "http://nas./"]) assert.equal(isPrivateHost(host(url)), true, url);
  assert.equal(mayFetch("http://nas/v.m3u8", "https://example.com/"), false);
});

test("3fcc23b: LAN-only suffixes count as private fetch targets", () => {
  for (const name of ["x.lan", "x.home", "x.corp", "x.localdomain", "x.intranet", "x.private", "x.router", "x.home.arpa"]) {
    assert.equal(isPrivateHost(name), true, name);
  }
});

test("3fcc23b: empty, file:, about: and extension pages count as public", () => {
  for (const page of [undefined, null, "", "file:///C:/page.html", "about:blank", "about:srcdoc",
    "chrome-extension://abcdef/popup.html", "data:text/html,hi", "not a url"]) {
    assert.equal(mayFetch(LAN, page), false, String(page));
    assert.throws(() => checkAllowed(LAN, page), /local network/, String(page));
  }
});

test("3fcc23b: only an http(s) page on a private host unlocks private targets", () => {
  assert.equal(mayFetch(LAN, "http://192.168.1.10/"), true);
  assert.equal(mayFetch(LAN, "https://192.168.1.10/"), true);
  assert.equal(mayFetch(LAN, "ws://192.168.1.10/"), false);
  assert.equal(mayFetch(LAN, "ftp://192.168.1.10/"), false);
});

test("620be50: a registrable .box page cannot unlock the local network", () => {
  assert.equal(isPrivatePage("evil.box"), false);
  assert.equal(mayFetch(LAN, "https://evil.box/"), false);
  assert.throws(() => checkAllowed(LAN, "https://evil.box/"), /local network/);
});

test("620be50: a single-label page (possibly a public TLD like 'ai') cannot unlock the local network", () => {
  assert.equal(isPrivatePage("ai"), false);
  assert.equal(mayFetch(LAN, "http://ai/"), false);
  assert.equal(mayFetch(LAN, "http://router/"), false);
});

test("620be50: non-reserved LAN-ish suffix pages (.lan, .corp, .home) cannot unlock the local network", () => {
  for (const page of ["https://intranet.corp/", "http://nas.lan/", "http://files.home/", "http://x.localdomain/"]) {
    assert.equal(mayFetch(LAN, page), false, page);
  }
});

test("620be50: reserved names and literal private IPs still unlock the local network", () => {
  for (const page of ["http://localhost:8080/", "http://app.localhost/", "http://nas.local/", "http://svc.internal/",
    "http://printer.home.arpa/", "http://10.0.0.1/", "http://[fd00::1]/", "http://[::1]/"]) {
    assert.equal(mayFetch(LAN, page), true, page);
    assert.doesNotThrow(() => checkAllowed(LAN, page), page);
  }
});

test("620be50: a public IP page cannot unlock the local network", () => {
  assert.equal(mayFetch(LAN, "http://8.8.8.8/"), false);
  assert.equal(mayFetch(LAN, "http://[2606:4700::1111]/"), false);
});

test("afa2525: .box stays a private fetch target (fritz.box from a public page is blocked)", () => {
  assert.equal(isPrivateHost("fritz.box"), true);
  assert.equal(mayFetch("http://fritz.box/v.m3u8", "https://example.com/"), false);
  assert.equal(mayFetch("http://fritz.box/v.m3u8", "http://192.168.178.20/"), true);
});
