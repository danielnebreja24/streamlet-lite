// Pins the size limits (commits d3f65a9 and 8f241ae): a hostile playlist must be refused before it can make
// the engine allocate an unbounded piece list. The 64 GB whole-file cap and the free-space check live in
// offscreen.js and are covered by that file's tests; here we pin the DASH whole-file plan they act on.
import test from "node:test";
import assert from "node:assert/strict";
import { DOMParser } from "linkedom";
import { planDash } from "../../engine/dash.js";
import { parseMedia } from "../../engine/hls.js";
import { MAX_PLAYLIST_BYTES, MAX_SEGMENTS } from "../../engine/util.js";

const parseXml = (text) => new DOMParser().parseFromString(text, "text/xml");
const URL_ = "https://cdn.example.com/manifest.mpd";
const plan = (text) => planDash(text, URL_, "best", parseXml);
const mpd = (set, attrs = 'mediaPresentationDuration="PT10S"') =>
  `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" ${attrs}><Period><AdaptationSet contentType="video">${set}<Representation id="v" bandwidth="1"/></AdaptationSet></Period></MPD>`;

const quickly = (fn, pattern) => {
  const started = performance.now();
  assert.throws(fn, pattern);
  assert.ok(performance.now() - started < 1000, "the limit must trip before the list is built");
};

test("limits are 10000 pieces and 5 MiB playlists", () => {
  assert.equal(MAX_SEGMENTS, 10_000);
  assert.equal(MAX_PLAYLIST_BYTES, 5 * 1024 * 1024);
});

test("DASH bomb: a SegmentTimeline repeat of a billion is refused before allocating", () => {
  // The same manifest test/fixtures.mjs writes for the end-to-end test (test/fixtures/dash-bomb).
  const bomb = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period><AdaptationSet contentType="video" mimeType="video/mp4">
    <SegmentTemplate media="seg-$Number$.m4s" initialization="init.mp4" timescale="1000">
      <SegmentTimeline><S t="0" d="1" r="999999999"/></SegmentTimeline>
    </SegmentTemplate>
    <Representation id="v" bandwidth="1000" width="640" height="360"/>
  </AdaptationSet></Period>
</MPD>`;
  quickly(() => plan(bomb), /The DASH playlist has too many pieces\./);
});

test("DASH bomb: repeats are counted across timeline entries, not per entry", () => {
  const half = MAX_SEGMENTS / 2;
  quickly(() => plan(mpd(`<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="${half - 1}"/><S d="1" r="${half}"/></SegmentTimeline></SegmentTemplate>`)),
    /too many pieces/);
});

test("DASH bomb: an open-ended repeat (r=-1) over a huge period is refused", () => {
  quickly(() => plan(mpd('<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="-1"/></SegmentTimeline></SegmentTemplate>',
    'mediaPresentationDuration="P99999D"')), /too many pieces/);
});

test("DASH bomb: a tiny fixed piece duration over a long period is refused", () => {
  quickly(() => plan(mpd('<SegmentTemplate media="$Number$" duration="1" timescale="1000"/>', 'mediaPresentationDuration="P1D"')),
    /too many pieces/);
});

test("DASH bomb: an infinite piece count (overflowing duration) is refused", () => {
  quickly(() => plan(mpd('<SegmentTemplate media="$Number$" duration="1"/>', `mediaPresentationDuration="P${"9".repeat(400)}D"`)),
    /too many pieces/);
});

test("DASH bomb: a SegmentList longer than the piece limit is refused", () => {
  const urls = '<SegmentURL media="s.m4s"/>'.repeat(MAX_SEGMENTS + 1);
  quickly(() => plan(mpd(`<SegmentList>${urls}</SegmentList>`)), /too many pieces/);
});

test("DASH: exactly MAX_SEGMENTS pieces is still allowed", () => {
  const result = plan(mpd(`<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="${MAX_SEGMENTS - 1}"/></SegmentTimeline></SegmentTemplate>`));
  assert.equal(result.tracks[0].segments.length, MAX_SEGMENTS);
});

test("HLS: a media playlist with more than MAX_SEGMENTS pieces is refused", () => {
  const body = Array.from({ length: MAX_SEGMENTS + 1 }, (_, i) => `#EXTINF:1,\n${i}.ts`).join("\n");
  assert.throws(() => parseMedia(`#EXTM3U\n${body}\n#EXT-X-ENDLIST`, URL_), /The playlist has too many pieces\./);
});

test("8f241ae: a SegmentBase representation is planned as one whole file (so the 64 GB cap can apply)", () => {
  const text = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S"><Period>
    <AdaptationSet contentType="video"><Representation id="v" bandwidth="1"><BaseURL>big.mp4</BaseURL><SegmentBase/></Representation></AdaptationSet>
  </Period></MPD>`;
  assert.deepEqual(plan(text).tracks, [{ kind: "video", wholeFile: "https://cdn.example.com/big.mp4" }]);
});
