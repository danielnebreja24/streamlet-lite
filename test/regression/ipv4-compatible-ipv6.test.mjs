// A public page could make the extension fetch loopback or LAN addresses written as IPv4-compatible
// IPv6 (http://[::127.0.0.1]/), because only the IPv4-mapped form (::ffff:a.b.c.d) was decoded.
import test from "node:test";
import assert from "node:assert/strict";
import "../../engine/hosts.js";

const host = (url) => new URL(url).hostname;

test("::a.b.c.d loopback and LAN addresses count as private", () => {
  for (const url of ["http://[::127.0.0.1]/", "http://[::10.0.0.1]/", "http://[::172.16.0.1]/", "http://[::192.168.0.10]/",
    "http://[::169.254.169.254]/"]) {
    assert.equal(globalThis.isPrivateHost(host(url)), true, url);
  }
});

test("a public page cannot fetch ::127.0.0.1", () => {
  assert.equal(globalThis.mayFetch("http://[::127.0.0.1]/a.m3u8", "https://example.com/watch"), false);
});

test("::a.b.c.d with a public IPv4 stays public, and :: / ::1 stay private", () => {
  assert.equal(globalThis.isPrivateHost(host("http://[::8.8.8.8]/")), false);
  assert.equal(globalThis.isPrivateHost("::"), true);
  assert.equal(globalThis.isPrivateHost("::1"), true);
});
