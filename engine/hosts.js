// Which hosts are on the user's own machine or network. Shared by the background worker (importScripts)
// and the engine (imported for its side effect), so it defines globals instead of exporting.
//
// Works on the hostname as new URL() returns it, which has already turned other IPv4 spellings
// (2130706433, 0x7f.1, 0177.0.0.1) into dotted decimal and IPv6 into its compressed form. Names that
// resolve to private addresses through DNS cannot be caught here: extensions have no DNS lookup.

(() => {
  function ipv4Private(a, b) {
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 192 && b === 0) || a >= 224; // 192.0.0/24 special, 224/4 multicast, 240/4 reserved and broadcast
  }

  // "::ffff:7f00:1" -> [0,0,0,0,0,0xffff,0x7f00,1], or null if it is not an IPv6 address.
  function ipv6Groups(host) {
    if (!host.includes(":")) return null;
    let text = host;
    const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/); // a trailing embedded IPv4
    if (dotted) {
      const [a, b, c, d] = dotted.slice(1).map(Number);
      text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const parse = (part) => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []);
    const head = parse(halves[0]);
    const tail = halves.length === 2 ? parse(halves[1]) : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
    const groups = [...head, ...new Array(fill).fill(0), ...tail];
    return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
  }

  // Names commonly used only on local networks (fritz.box, nas.lan...). Used for the address being
  // fetched, so it errs toward "private": a false match only blocks fetching a public ".box" stream from
  // a public page. It is never used to decide that a page is private (see RESERVED_SUFFIXES).
  const LAN_SUFFIXES = ["localhost", "local", "internal", "home.arpa", "lan", "home", "corp", "intranet",
    "localdomain", "private", "box", "router"];
  // Reserved by standards, never assignable on the public internet. Used for the page, where "private"
  // grants access to the local network, so nothing a stranger could register may count.
  const RESERVED_SUFFIXES = ["localhost", "local", "internal", "home.arpa"];
  const hasSuffix = (host, list) => list.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));

  function isPrivateHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!host) return true;
    // A name without a dot (http://router/, http://nas/) only resolves on a local network.
    if (!host.includes(".") && !host.includes(":")) return true;
    if (hasSuffix(host, LAN_SUFFIXES)) return true;
    const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (v4) return ipv4Private(Number(v4[1]), Number(v4[2]));
    const groups = ipv6Groups(host);
    if (!groups) return false;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    const embedded = () => ipv4Private(g6 >> 8, g6 & 0xff);
    if (groups.slice(0, 6).every((g) => g === 0)) return (g6 === 0 && g7 <= 1) || embedded(); // ::, ::1, ::a.b.c.d
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return embedded(); // IPv4-mapped
    if (g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5) return embedded(); // NAT64
    if (g0 === 0x2002) return ipv4Private(g1 >> 8, g1 & 0xff); // 6to4 carries an IPv4 address
    return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00; // ULA, link-local, multicast
  }

  // Whether a page is on the user's own machine or network, judged strictly: only literal private IP
  // addresses and reserved names count, never a registrable name (a stranger could own "x.box" or "ai").
  function isPrivatePage(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!host) return false;
    if (hasSuffix(host, RESERVED_SUFFIXES)) return true;
    const literalIp = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
    return literalIp && isPrivateHost(host);
  }

  // A private address may only be fetched when the page the video came from is private too.
  function mayFetch(url, pageUrl) {
    let host;
    try {
      host = new URL(url).hostname;
    } catch {
      return false;
    }
    if (!isPrivateHost(host)) return true;
    // Only a real http(s) page on a private address may reach private addresses; anything else
    // (no page, an extension page, a blank or malformed URL) is treated as public.
    try {
      const page = new URL(pageUrl);
      return /^https?:$/.test(page.protocol) && isPrivatePage(page.hostname);
    } catch {
      return false;
    }
  }

  // isPrivateHost as declarativeNetRequest conditions, for block rules. The engine's fetch() follows
  // redirects inside the browser, and Chrome hides a redirect's target from extensions (redirect:
  // "manual" gives an opaque response), so a redirect from a public server to a local address can only
  // be stopped by rules the browser checks on every hop before sending it. A URL is local if any one
  // condition matches. They are split because Chrome refuses regexes over a small memory limit.
  // Matched against canonical URLs (lowercase host, dotted-decimal IPv4). The first one is broader than
  // isPrivateHost on purpose: every IPv6 literal, user:password@ and trailing-dot host counts as local,
  // since a public stream reached that way is vanishingly rare and classifying them by regex is
  // error-prone.
  const ending = "(?::\\d*)?(?:[/?#]|$)";
  const ipv4 = "(?:(?:0|10|127|22[4-9]|2[3-5]\\d)\\.\\d{1,3}|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|" +
    "192\\.(?:168|0)|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])|198\\.1[89])\\.\\d{1,3}\\.\\d{1,3}";
  const PRIVATE_URL_CONDITIONS = [
    // IPv6 literal | user:password@ | trailing dot | a name without a dot (http://router/)
    { regexFilter: `^https?://(?:\\[|[^/?#]*@|[^/?#]*\\.${ending}|[^/?#@:.\\[\\]]+${ending})` },
    { regexFilter: `^https?://${ipv4}\\.*${ending}` },
    { requestDomains: [...LAN_SUFFIXES] }, // the name and every name under it
  ];

  globalThis.PRIVATE_URL_CONDITIONS = PRIVATE_URL_CONDITIONS;
  globalThis.isPrivateHost = isPrivateHost;
  globalThis.isPrivatePage = isPrivatePage;
  globalThis.mayFetch = mayFetch;
})();
