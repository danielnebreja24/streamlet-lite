import test from "node:test";
import assert from "node:assert/strict";
import {
  QUALITY_PREFERENCES, chooseVideo, isMasterPlaylist, normalizeQuality, parseAttributes, parseMaster, parseMedia,
  qualityInfo,
} from "../../engine/hls.js";
import { MAX_SEGMENTS } from "../../engine/util.js";

const BASE = "https://cdn.example.com/show/master.m3u8";
const media = (body, { end = true } = {}) => `#EXTM3U\n#EXT-X-TARGETDURATION:10\n${body}\n${end ? "#EXT-X-ENDLIST\n" : ""}`;

test("normalizeQuality accepts known preferences, case-insensitively, else 'best'", () => {
  assert.deepEqual([...QUALITY_PREFERENCES], ["best", "2160", "1440", "1080", "720", "480", "smallest"]);
  assert.equal(normalizeQuality("720"), "720");
  assert.equal(normalizeQuality("SMALLEST"), "smallest");
  assert.equal(normalizeQuality(1080), "1080");
  assert.equal(normalizeQuality("360"), "best");
  assert.equal(normalizeQuality(""), "best");
  assert.equal(normalizeQuality(undefined), "best");
});

const r360 = { name: "360", height: 360, bandwidth: 800 };
const r720 = { name: "720", height: 720, bandwidth: 3000 };
const r720hi = { name: "720hi", height: 720, bandwidth: 4000 };
const r1080 = { name: "1080", height: 1080, bandwidth: 6000 };
const noHeight = { name: "nh", bandwidth: 9000 };
const pick = (list, pref) => chooseVideo(list, pref)?.name ?? null;

test("chooseVideo: nothing to choose from", () => {
  assert.equal(chooseVideo([], "best"), null);
});

test("chooseVideo: best picks the tallest, then the highest bandwidth", () => {
  assert.equal(pick([r360, r720hi, r1080, r720], "best"), "1080");
  assert.equal(pick([r720hi, r720], "best"), "720hi");
  assert.equal(pick([r720, r720hi], undefined), "720hi");
  assert.equal(pick([{ name: "a" }, { name: "b", bandwidth: 1 }], "best"), "b"); // missing fields count as 0
  assert.equal(pick([{ name: "b", bandwidth: 1 }, { name: "a" }], "best"), "b");
  assert.equal(pick([{ name: "a" }, { name: "h", height: 1 }], "best"), "h");
  assert.equal(pick([{ name: "h", height: 1 }, { name: "a" }], "best"), "h");
});

test("chooseVideo: smallest prefers the shortest rendition that has a height", () => {
  assert.equal(pick([r1080, noHeight, r720, r360], "smallest"), "360");
  assert.equal(pick([r720hi, r720], "smallest"), "720");
  assert.equal(pick([{ name: "a", bandwidth: 5 }, { name: "b", bandwidth: 2 }], "smallest"), "b");
});

test("chooseVideo: a height cap never upscales", () => {
  assert.equal(pick([r360, r720, r720hi, r1080], "720"), "720hi"); // best at or below
  assert.equal(pick([r360, r1080], "720"), "360");
  assert.equal(pick([r1080, { name: "1440", height: 1440 }], "480"), "1080"); // lowest above the cap
  assert.equal(pick([noHeight, { name: "nh2", bandwidth: 100 }], "1080"), "nh"); // no heights: best bandwidth
  assert.equal(pick([r720, { name: "2160", height: 2160 }, { name: "1440", height: 1440 }], "2160"), "2160");
  assert.equal(pick([r720, { name: "1440", height: 1440 }], "1440"), "1440");
});

test("qualityInfo describes the rendition", () => {
  assert.deepEqual(qualityInfo(null), {});
  assert.deepEqual(qualityInfo({ height: 720, bandwidth: 2_500_000 }),
    { qualityLabel: "720p · 2.5 Mbps", selectedHeight: 720, selectedBandwidth: 2_500_000 });
  assert.deepEqual(qualityInfo({ height: 720, bandwidth: 1 }, 4_000_000),
    { qualityLabel: "720p · 4.0 Mbps", selectedHeight: 720, selectedBandwidth: 4_000_000 });
  assert.deepEqual(qualityInfo({}), { qualityLabel: "", selectedHeight: 0, selectedBandwidth: 0 });
  assert.deepEqual(qualityInfo({ bandwidth: 1_000_000 }), { qualityLabel: "1.0 Mbps", selectedHeight: 0, selectedBandwidth: 1_000_000 });
});

test("parseAttributes reads quoted and unquoted values", () => {
  assert.deepEqual(parseAttributes('BANDWIDTH=1280000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720, NAME="a \\"b\\""'), {
    BANDWIDTH: "1280000", CODECS: "avc1.4d401f,mp4a.40.2", RESOLUTION: "1280x720", NAME: 'a \\"b\\"',
  });
  assert.deepEqual(parseAttributes("METHOD=NONE"), { METHOD: "NONE" });
  assert.deepEqual(parseAttributes(""), {});
  assert.deepEqual(parseAttributes('X="unterminated'), { X: '"unterminated' });
});

test("parseAttributes keeps the first of duplicated attributes", () => {
  assert.deepEqual(parseAttributes('URI="a.key",URI="b.key"'), { URI: "a.key" });
});

test("isMasterPlaylist looks for EXT-X-STREAM-INF", () => {
  assert.equal(isMasterPlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8"), true);
  assert.equal(isMasterPlaylist(media("#EXTINF:1,\na.ts")), false);
});

const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=NO,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="main",DEFAULT=YES,AUTOSELECT=YES,URI="audio/main.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="fr",URI="audio/fr.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="x",URI="https://other.example.com/x.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="muxed"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en",URI="subs/en.m3u8"

#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="aud"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"
# a comment between the tag and its URI
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
audio-only.m3u8
`;

test("parseMaster picks the video, its default audio and lists every rendition", () => {
  const result = parseMaster(master, BASE, "best");
  assert.equal(result.videoUrl, "https://cdn.example.com/show/1080/index.m3u8");
  assert.equal(result.audioUrl, "https://cdn.example.com/show/audio/main.m3u8");
  assert.deepEqual(result.info, { qualityLabel: "1080p · 4.5 Mbps", selectedHeight: 1080, selectedBandwidth: 4_500_000 });
  assert.deepEqual(result.variantUrls, [
    "https://cdn.example.com/show/360/index.m3u8",
    "https://cdn.example.com/show/1080/index.m3u8",
    "https://cdn.example.com/show/audio-only.m3u8",
    "https://cdn.example.com/show/audio/en.m3u8",
    "https://cdn.example.com/show/audio/main.m3u8",
    "https://cdn.example.com/show/audio/fr.m3u8",
    "https://other.example.com/x.m3u8",
  ]);
});

test("parseMaster honours the quality preference and never picks audio-only as video", () => {
  assert.equal(parseMaster(master, BASE, "480").videoUrl, "https://cdn.example.com/show/360/index.m3u8");
  assert.equal(parseMaster(master, BASE, "smallest").videoUrl, "https://cdn.example.com/show/360/index.m3u8");
});

test("parseMaster: audio choice prefers AUTOSELECT when nothing is DEFAULT, else the first", () => {
  const text = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="first.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",AUTOSELECT=YES,URI="auto.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"
v.m3u8`;
  assert.equal(parseMaster(text, BASE).audioUrl, "https://cdn.example.com/show/auto.m3u8");
  const tie = text.replace("AUTOSELECT=YES,", "");
  assert.equal(parseMaster(tie, BASE).audioUrl, "https://cdn.example.com/show/first.m3u8");
});

test("parseMaster: no separate audio when the group is unknown or missing", () => {
  const text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO=\"nope\"\nv.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=10\nw.m3u8";
  const result = parseMaster(text, BASE);
  assert.equal(result.videoUrl, "https://cdn.example.com/show/v.m3u8");
  assert.equal(result.audioUrl, null);
  assert.deepEqual(result.info, { qualityLabel: "0.0 Mbps", selectedHeight: 0, selectedBandwidth: 1000 });
});

test("parseMaster: only audio-only renditions are still usable", () => {
  const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.5"\nb.m3u8';
  assert.equal(parseMaster(text, BASE).videoUrl, "https://cdn.example.com/show/b.m3u8");
});

test("parseMaster: a stream tag with no URI after it is skipped", () => {
  assert.throws(() => parseMaster("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n", BASE),
    /The master playlist lists no renditions\./);
  const text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\n#EXT-X-ENDLIST";
  assert.deepEqual(parseMaster(text, BASE).variantUrls, ["https://cdn.example.com/show/v.m3u8"]);
});

test("parseMaster: a rendition without any bandwidth counts as 0", () => {
  const result = parseMaster("#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nv.m3u8", BASE);
  assert.deepEqual(result.info, { qualityLabel: "360p", selectedHeight: 360, selectedBandwidth: 0 });
});

test("parseMaster: a bad resolution counts as unknown height", () => {
  const result = parseMaster("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=big\nv.m3u8", BASE);
  assert.equal(result.info.selectedHeight, 0);
});

test("parseMaster rejects non-HTTP rendition addresses", () => {
  assert.throws(() => parseMaster("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nfile:///etc/passwd", BASE),
    /Only HTTP and HTTPS/);
});

test("parseMedia rejects text that is not a playlist", () => {
  assert.throws(() => parseMedia("<html>", BASE), /did not return an HLS playlist/);
});

test("parseMedia rejects live playlists", () => {
  assert.throws(() => parseMedia(media("#EXTINF:1,\na.ts", { end: false }), BASE), /live stream/);
});

test("parseMedia rejects playlists without pieces", () => {
  assert.throws(() => parseMedia(media(""), BASE), /The playlist has no video pieces\./);
});

test("parseMedia lists pieces, resolves URLs and sums durations", () => {
  const result = parseMedia(media("#EXTINF:4.5,\nseg/a.ts\r\n#EXTINF:bad,\nhttps://x.example.com/b.ts\n#EXT-X-UNKNOWN:1\n\nc.ts"), BASE);
  assert.equal(result.init, null);
  assert.deepEqual(result.segments, [
    { url: "https://cdn.example.com/show/seg/a.ts", range: null, key: null },
    { url: "https://x.example.com/b.ts", range: null, key: null },
    { url: "https://cdn.example.com/show/c.ts", range: null, key: null },
  ]);
  assert.equal(result.duration, 4.5);
});

test("parseMedia: AES-128 with an explicit IV", () => {
  const { segments } = parseMedia(media('#EXT-X-KEY:METHOD=AES-128,URI="k.key",IV=0x0000000000000000000000000000000A\n#EXTINF:1,\na.ts'), BASE);
  assert.equal(segments[0].key.uri, "https://cdn.example.com/show/k.key");
  assert.deepEqual([...segments[0].key.iv], [...new Array(15).fill(0), 10]);
});

test("parseMedia: AES-128 without an IV uses the media sequence number", () => {
  const { segments } = parseMedia(media('#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity",URI="k.key"\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\nc.ts'), BASE);
  assert.equal(segments[0].key.iv.at(-1), 7);
  assert.equal(segments[1].key.iv.at(-1), 8);
  assert.equal(segments[2].key, null);
});

test("parseMedia: a key tag without METHOD means no encryption, and a junk sequence counts as 0", () => {
  const { segments } = parseMedia(media('#EXT-X-MEDIA-SEQUENCE:abc\n#EXT-X-KEY:URI="k.key"\n#EXTINF:1,\na.ts'), BASE);
  assert.equal(segments[0].key, null);
});

test("parseMedia refuses DRM and unusable keys", () => {
  for (const tag of [
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"',
    '#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="com.apple.streamingkeydelivery",URI="k.key"',
    "#EXT-X-KEY:METHOD=AES-128",
  ]) {
    assert.throws(() => parseMedia(media(`${tag}\n#EXTINF:1,\na.ts`), BASE), /DRM-protected/, tag);
  }
});

test("parseMedia: byte ranges with offsets and continuing from the previous range", () => {
  const { segments } = parseMedia(media(
    "#EXT-X-BYTERANGE:100@0\n#EXTINF:1,\nall.mp4\n#EXT-X-BYTERANGE:50\n#EXTINF:1,\nall.mp4\n#EXT-X-BYTERANGE:10\n#EXTINF:1,\nother.mp4"), BASE);
  assert.deepEqual(segments.map((s) => s.range), [[0, 99], [100, 149], [0, 9]]);
});

test("parseMedia rejects bad byte ranges", () => {
  for (const spec of ["0", "-5", "abc", "10@x"]) {
    assert.throws(() => parseMedia(media(`#EXT-X-BYTERANGE:${spec}\n#EXTINF:1,\na.ts`), BASE), /Bad byte range\./, spec);
  }
});

test("parseMedia: EXT-X-MAP init segment, with range and key", () => {
  const result = parseMedia(media(
    '#EXT-X-MEDIA-SEQUENCE:3\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"\n#EXT-X-BYTERANGE:1000\n#EXTINF:1,\ninit.mp4'), BASE);
  assert.equal(result.init.url, "https://cdn.example.com/show/init.mp4");
  assert.deepEqual(result.init.range, [0, 719]);
  assert.equal(result.init.key.iv.at(-1), 3);
  assert.deepEqual(result.segments[0].range, [720, 1719]); // continues after the init range
});

test("parseMedia: init key with an explicit IV; init without a key", () => {
  const withIv = parseMedia(media('#EXT-X-KEY:METHOD=AES-128,URI="k.key",IV=0x1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.ts'), BASE);
  assert.equal(withIv.init.key.iv.at(-1), 1);
  assert.equal(withIv.init.range, null);
  const plain = parseMedia(media('#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.ts'), BASE);
  assert.equal(plain.init.key, null);
});

test("parseMedia: a MAP without URI is ignored and a repeated identical MAP is fine", () => {
  const result = parseMedia(media('#EXT-X-MAP:BYTERANGE="1@0"\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:1,\na.ts\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:1,\nb.ts'), BASE);
  assert.equal(result.init.url, "https://cdn.example.com/show/i.mp4");
  assert.equal(result.segments.length, 2);
});

test("parseMedia refuses a stream whose init segment changes part-way", () => {
  assert.throws(() => parseMedia(media('#EXT-X-MAP:URI="a.mp4"\n#EXTINF:1,\na.ts\n#EXT-X-MAP:URI="b.mp4"\n#EXTINF:1,\nb.ts'), BASE),
    /switches format part-way/);
  assert.throws(() => parseMedia(media('#EXT-X-MAP:URI="a.mp4",BYTERANGE="10@0"\n#EXT-X-MAP:URI="a.mp4",BYTERANGE="10@10"\n#EXTINF:1,\na.ts'), BASE),
    /switches format part-way/);
});

test("parseMedia allows exactly MAX_SEGMENTS pieces and refuses one more", () => {
  const pieces = (n) => Array.from({ length: n }, (_, i) => `#EXTINF:1,\n${i}.ts`).join("\n");
  assert.equal(parseMedia(media(pieces(MAX_SEGMENTS)), BASE).segments.length, MAX_SEGMENTS);
  assert.throws(() => parseMedia(media(pieces(MAX_SEGMENTS + 1)), BASE), /too many pieces/);
});
