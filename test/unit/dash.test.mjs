import test from "node:test";
import assert from "node:assert/strict";
import { DOMParser } from "linkedom";
import { isoDuration, planDash } from "../../engine/dash.js";
import { MAX_SEGMENTS } from "../../engine/util.js";

const URL_ = "https://cdn.example.com/v/manifest.mpd";
const parseXml = (text) => new DOMParser().parseFromString(text, "text/xml");
const mpd = (body, attrs = 'mediaPresentationDuration="PT10S"') =>
  `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" ${attrs}>${body}</MPD>`;
const plan = (text, preference = "best") => planDash(text, URL_, preference, parseXml);
const videoSet = (inner, attrs = 'contentType="video"') => `<AdaptationSet ${attrs}>${inner}</AdaptationSet>`;

test("isoDuration parses ISO-8601 durations to seconds", () => {
  assert.equal(isoDuration("PT10S"), 10);
  assert.equal(isoDuration("PT1H2M3.5S"), 3723.5);
  assert.equal(isoDuration("P1DT1S"), 86401);
  assert.equal(isoDuration("P2D"), 172800);
  assert.equal(isoDuration("PT0.25H"), 900);
  assert.equal(isoDuration("PT"), 0);
  assert.equal(isoDuration("10 seconds"), 0);
  assert.equal(isoDuration(null), 0);
  assert.equal(isoDuration(undefined), 0);
});

test("planDash rejects documents that are not an MPD", () => {
  assert.throws(() => plan("<html><body/></html>"), /did not return a DASH playlist/);
  assert.throws(() => planDash("", URL_, "best", () => ({ documentElement: null, getElementsByTagName: () => [] })),
    /did not return a DASH playlist/);
  // DOMParser in the browser reports malformed XML as a <parsererror> element.
  assert.throws(() => plan(mpd("<parsererror>bad</parsererror>")), /did not return a DASH playlist/);
});

test("planDash rejects live (dynamic) manifests", () => {
  assert.throws(() => plan(mpd("<Period/>", 'type="dynamic"').replace('type="static" ', "")), /live stream/);
});

test("planDash rejects a manifest without periods", () => {
  assert.throws(() => plan(mpd("")), /The DASH playlist has no content\./);
});

test("planDash rejects a manifest without video", () => {
  assert.throws(() => plan(mpd('<Period><AdaptationSet contentType="audio"><Representation id="a" bandwidth="1"/></AdaptationSet></Period>')),
    /The DASH playlist has no video\./);
});

test("planDash refuses protected video", () => {
  const rep = '<Representation id="v" bandwidth="1" height="360"><BaseURL>v.mp4</BaseURL></Representation>';
  assert.throws(() => plan(mpd(`<Period>${videoSet(`<ContentProtection schemeIdUri="x"/>${rep}`)}</Period>`)), /DRM-protected/);
  const repProtected = rep.replace("<BaseURL>", '<ContentProtection schemeIdUri="x"/><BaseURL>');
  assert.throws(() => plan(mpd(`<Period>${videoSet(repProtected)}</Period>`)), /DRM-protected/);
});

const templated = mpd(`<Period>
  <AdaptationSet mimeType="video/mp4" width="1920">
    <SegmentTemplate media="$RepresentationID$/seg-$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="1" timescale="1000">
      <SegmentTimeline><S t="0" d="4000" r="1"/><S d="2000"/></SegmentTimeline>
    </SegmentTemplate>
    <Representation id="v720" bandwidth="3000000" height="720"/>
    <Representation id="v1080" bandwidth="6000000" height="1080" width="1920"/>
  </AdaptationSet>
  <AdaptationSet mimeType="audio/mp4">
    <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
    <SegmentTemplate media="a/$Time$.m4s" initialization="a/init.mp4" timescale="1000">
      <SegmentTimeline><S t="0" d="5000" r="1"/></SegmentTimeline>
    </SegmentTemplate>
    <Representation id="a1" bandwidth="128000"/>
  </AdaptationSet>
  <AdaptationSet mimeType="audio/mp4">
    <Representation id="a2" bandwidth="256000"><BaseURL>commentary.mp4</BaseURL></Representation>
  </AdaptationSet>
  <AdaptationSet contentType="text"><Representation id="t" bandwidth="1"/></AdaptationSet>
  <AdaptationSet mimeType="application/ttml+xml"><Representation id="t2" bandwidth="1"/></AdaptationSet>
</Period>`);

test("planDash: SegmentTemplate with timeline, best video and main audio", () => {
  const result = plan(templated);
  assert.deepEqual(result.tracks, [
    {
      kind: "video",
      init: "https://cdn.example.com/v/v1080/init.mp4",
      segments: ["00001", "00002", "00003"].map((n) => `https://cdn.example.com/v/v1080/seg-${n}.m4s`),
    },
    { kind: "audio", init: "https://cdn.example.com/v/a/init.mp4", segments: ["0", "5000"].map((t) => `https://cdn.example.com/v/a/${t}.m4s`) },
  ]);
  assert.deepEqual(result.info, { qualityLabel: "1080p · 6.1 Mbps", selectedHeight: 1080, selectedBandwidth: 6_128_000 });
  assert.equal(result.duration, 10);
});

test("planDash: quality preference picks a lower rendition", () => {
  assert.equal(plan(templated, "720").tracks[0].init, "https://cdn.example.com/v/v720/init.mp4");
});

test("planDash: without a main role the highest-bandwidth unprotected audio wins", () => {
  const result = plan(templated.replace('value="main"', 'value="alternate"'));
  assert.deepEqual(result.tracks[1], { kind: "audio", wholeFile: "https://cdn.example.com/v/commentary.mp4" });
});

test("planDash: the highest-bandwidth audio wins whatever its position", () => {
  const audio = (id, bw) => `<AdaptationSet contentType="audio"><Representation id="${id}" bandwidth="${bw}"><BaseURL>${id}.mp4</BaseURL></Representation></AdaptationSet>`;
  const text = mpd(`<Period>${videoSet('<Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation>')}${audio("hi", 300)}${audio("lo", 100)}${audio("mid", 200)}</Period>`);
  assert.equal(plan(text).tracks[1].wholeFile, "https://cdn.example.com/v/hi.mp4");
});

test("planDash: protected audio is skipped, leaving video only", () => {
  const text = mpd(`<Period>${videoSet('<Representation id="v" bandwidth="1000000" height="360"><BaseURL>v.mp4</BaseURL></Representation>')}
    <AdaptationSet contentType="audio"><ContentProtection/><Role value="main"/><Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation></AdaptationSet>
  </Period>`);
  const result = plan(text);
  assert.equal(result.tracks.length, 1);
  assert.deepEqual(result.info, { qualityLabel: "360p · 1.0 Mbps", selectedHeight: 360, selectedBandwidth: 1_000_000 });
});

test("planDash: representation mimeType decides the kind when the set has none", () => {
  const text = mpd(`<Period><AdaptationSet>
    <Representation id="v" mimeType="video/mp4" bandwidth="5" height="240"><BaseURL>v.mp4</BaseURL></Representation>
    <Representation id="a" mimeType="audio/mp4" bandwidth="5"><BaseURL>a.mp4</BaseURL></Representation>
    <Representation id="x" bandwidth="5"><BaseURL>x.mp4</BaseURL></Representation>
  </AdaptationSet></Period>`);
  assert.deepEqual(plan(text).tracks, [
    { kind: "video", wholeFile: "https://cdn.example.com/v/v.mp4" },
    { kind: "audio", wholeFile: "https://cdn.example.com/v/a.mp4" },
  ]);
});

test("planDash: BaseURL is resolved through MPD, Period, AdaptationSet and Representation; blanks are ignored", () => {
  const text = mpd(`<BaseURL>https://media.example.org/root/</BaseURL><Period><BaseURL>  </BaseURL>
    ${videoSet('<BaseURL>video/</BaseURL><Representation id="v" bandwidth="1"><BaseURL>file.mp4</BaseURL><SegmentBase indexRange="0-100"/></Representation>')}
  </Period>`);
  assert.deepEqual(plan(text).tracks, [{ kind: "video", wholeFile: "https://media.example.org/root/video/file.mp4" }]);
});

test("planDash: a whole-file BaseURL must still be HTTP(S)", () => {
  const text = mpd(`<Period>${videoSet('<Representation id="v" bandwidth="1"><BaseURL>ftp://x.example.com/v.mp4</BaseURL></Representation>')}</Period>`);
  assert.throws(() => plan(text), /Only HTTP and HTTPS/);
});

test("planDash: a representation with no pieces and no BaseURL is unsupported", () => {
  assert.throws(() => plan(mpd(`<Period>${videoSet('<Representation id="v" bandwidth="1"/>')}</Period>`)),
    /uses a layout that is not supported/);
});

test("planDash: SegmentTemplate with a fixed duration and the period length", () => {
  const text = mpd(`<Period duration="PT9S">${videoSet(`<SegmentTemplate media="$Bandwidth$_$Number$_$Time$_$$.m4s" duration="4" startNumber="0"/>
    <Representation id="v" bandwidth="500" height="480"/>`)}</Period>`, 'mediaPresentationDuration="PT99S"');
  const result = plan(text);
  assert.deepEqual(result.tracks[0], {
    kind: "video", init: null,
    segments: ["500_0_0_$.m4s", "500_1_4_$.m4s", "500_2_8_$.m4s"].map((s) => `https://cdn.example.com/v/${s}`),
  });
  assert.equal(result.duration, 9); // the period's own length wins
});

test("planDash: template attributes merge from outer to inner levels, timescale 0 counts as 1", () => {
  const text = mpd(`<Period>${videoSet(`<SegmentTemplate media="outer-$Number$.m4s" duration="5" timescale="0"/>
    <Representation bandwidth="1"><SegmentTemplate media="inner-$RepresentationID$-$Number$.m4s"/></Representation>`)}</Period>`);
  assert.deepEqual(plan(text).tracks[0].segments, ["https://cdn.example.com/v/inner--1.m4s", "https://cdn.example.com/v/inner--2.m4s"]);
});

test("planDash: a missing bandwidth expands to an empty string", () => {
  const text = mpd(`<Period>${videoSet('<SegmentTemplate media="b$Bandwidth$-$Number$.m4s" duration="10"/><Representation id="v"/>')}</Period>`);
  assert.deepEqual(plan(text).tracks[0].segments, ["https://cdn.example.com/v/b-1.m4s"]);
});

test("planDash: a fixed-duration template needs a duration and a period length", () => {
  assert.throws(() => plan(mpd(`<Period>${videoSet('<SegmentTemplate media="$Number$.m4s"/><Representation id="v" bandwidth="1"/>')}</Period>`)),
    /no piece timeline or length/);
  assert.throws(() => plan(mpd(`<Period>${videoSet('<SegmentTemplate media="$Number$.m4s" duration="2"/><Representation id="v" bandwidth="1"/>')}</Period>`, "")),
    /no piece timeline or length/);
});

test("planDash: SegmentTimeline repeat -1 runs to the next entry's start", () => {
  const text = mpd(`<Period>${videoSet(`<SegmentTemplate media="$Time$.m4s" timescale="10">
    <SegmentTimeline><S t="0" d="10" r="-1"/><S t="30" d="5"/></SegmentTimeline></SegmentTemplate>
    <Representation id="v" bandwidth="1"/>`)}</Period>`);
  assert.deepEqual(plan(text).tracks[0].segments.map((u) => u.split("/").pop()), ["0.m4s", "10.m4s", "20.m4s", "30.m4s"]);
});

test("planDash: SegmentTimeline repeat -1 on the last entry runs to the end of the period", () => {
  const text = mpd(`<Period>${videoSet(`<SegmentTemplate media="$Number$.m4s" timescale="10">
    <SegmentTimeline><S d="40" r="-1"/></SegmentTimeline></SegmentTemplate>
    <Representation id="v" bandwidth="1"/>`)}</Period>`);
  assert.equal(plan(text).tracks[0].segments.length, 3); // 100 / 40 rounded up
});

test("planDash: SegmentTimeline repeat -1 with no known end is refused", () => {
  const timeline = '<SegmentTimeline><S d="40" r="-1"/><S d="10"/></SegmentTimeline>';
  const text = mpd(`<Period>${videoSet(`<SegmentTemplate media="$Number$.m4s">${timeline}</SegmentTemplate><Representation id="v" bandwidth="1"/>`)}</Period>`, "");
  assert.throws(() => plan(text), /has no end/);
});

test("planDash: a timeline entry without a duration is refused", () => {
  for (const d of ['d="0"', 'd="-4"', ""]) {
    const text = mpd(`<Period>${videoSet(`<SegmentTemplate media="$Number$.m4s"><SegmentTimeline><S ${d}/></SegmentTimeline></SegmentTemplate><Representation id="v" bandwidth="1"/>`)}</Period>`);
    assert.throws(() => plan(text), /A DASH piece has no duration\./, d);
  }
});

test("planDash: SegmentTimeline is inherited from an outer template", () => {
  const text = mpd(`<Period>${videoSet(`<SegmentTemplate timescale="1"><SegmentTimeline><S d="2" r="2"/></SegmentTimeline></SegmentTemplate>
    <Representation id="v" bandwidth="1"><SegmentTemplate media="$Number$.m4s" startNumber="10"/></Representation>`)}</Period>`);
  assert.deepEqual(plan(text).tracks[0].segments.map((u) => u.split("/").pop()), ["10.m4s", "11.m4s", "12.m4s"]);
});

test("planDash: SegmentList with Initialization on the representation", () => {
  const text = mpd(`<Period>${videoSet(`<Representation id="v" bandwidth="1"><SegmentList>
    <Initialization sourceURL="init.mp4"/><SegmentURL media="s1.m4s"/><SegmentURL media="s2.m4s"/></SegmentList></Representation>`)}</Period>`);
  assert.deepEqual(plan(text).tracks[0], {
    kind: "video", init: "https://cdn.example.com/v/init.mp4",
    segments: ["https://cdn.example.com/v/s1.m4s", "https://cdn.example.com/v/s2.m4s"],
  });
});

test("planDash: SegmentList inherited from the AdaptationSet, without Initialization", () => {
  const text = mpd(`<Period>${videoSet(`<SegmentList><Initialization/><SegmentURL media="s1.m4s"/></SegmentList><Representation id="v" bandwidth="1"/>`)}</Period>`);
  assert.deepEqual(plan(text).tracks[0], { kind: "video", init: null, segments: ["https://cdn.example.com/v/s1.m4s"] });
});

test("planDash: an empty SegmentList or one with a blank entry is refused", () => {
  for (const list of ["<SegmentList/>", '<SegmentList><SegmentURL media="a.m4s"/><SegmentURL/></SegmentList>']) {
    const text = mpd(`<Period>${videoSet(`<Representation id="v" bandwidth="1">${list}</Representation>`)}</Period>`);
    assert.throws(() => plan(text), /The DASH piece list is empty\./, list);
  }
});

test("planDash: multi-period manifests save the first period and say so", () => {
  const period = (seconds) => `<Period${seconds ? ` duration="${seconds}"` : ""}>${videoSet('<Representation id="v" bandwidth="1" height="144"><BaseURL>v.mp4</BaseURL></Representation>')}</Period>`;
  const known = plan(mpd(period("PT3S") + period("PT7S")));
  assert.equal(known.info.note, "only the first part of this multi-part stream was saved");
  assert.equal(known.duration, 3);
  const unknown = plan(mpd(period("") + period("")));
  assert.equal(unknown.duration, 10); // falls back to the whole presentation
  assert.equal(unknown.info.note, "only the first part of this multi-part stream was saved");
});

test("planDash: single-period manifest has no note", () => {
  assert.equal(plan(templated).info.note, undefined);
});

test("planDash: every piece limit is enforced", () => {
  const set = (template) => mpd(`<Period>${videoSet(`${template}<Representation id="v" bandwidth="1"/>`)}</Period>`);
  // Timeline repeat count.
  assert.throws(() => plan(set(`<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="${MAX_SEGMENTS}"/></SegmentTimeline></SegmentTemplate>`)), /too many pieces/);
  assert.equal(plan(set(`<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="${MAX_SEGMENTS - 1}"/></SegmentTimeline></SegmentTemplate>`)).tracks[0].segments.length, MAX_SEGMENTS);
  // Fixed duration.
  assert.throws(() => plan(mpd(`<Period>${videoSet('<SegmentTemplate media="$Number$" duration="1"/><Representation id="v" bandwidth="1"/>')}</Period>`, `mediaPresentationDuration="PT${MAX_SEGMENTS + 1}S"`)), /too many pieces/);
  assert.throws(() => plan(mpd(`<Period>${videoSet('<SegmentTemplate media="$Number$" duration="1"/><Representation id="v" bandwidth="1"/>')}</Period>`, `mediaPresentationDuration="P${"9".repeat(400)}D"`)), /too many pieces/);
  // SegmentList.
  const urls = '<SegmentURL media="s.m4s"/>'.repeat(MAX_SEGMENTS + 1);
  assert.throws(() => plan(set(`<SegmentList>${urls}</SegmentList>`)), /too many pieces/);
});

test("planDash works with a fake document whose elements expose no children", () => {
  // planDash only needs a DOM-like object; a node without a children list behaves as empty.
  const root = { localName: "MPD", getAttribute: () => null, children: undefined };
  const doc = { documentElement: root, getElementsByTagName: () => [] };
  assert.throws(() => planDash("", URL_, "best", () => doc), /no content/);
  const attrs = (map) => (name) => map[name] ?? null;
  const representation = { localName: "Representation", getAttribute: attrs({ id: "v", bandwidth: "1" }), children: undefined };
  const adaptation = { localName: "AdaptationSet", getAttribute: attrs({ contentType: "video" }), children: [representation] };
  const period = { localName: "Period", getAttribute: attrs({}), children: [adaptation] };
  const mpdRoot = { localName: "MPD", getAttribute: attrs({}), children: [period] };
  assert.throws(() => planDash("", URL_, "best", () => ({ documentElement: mpdRoot, getElementsByTagName: () => [] })),
    /uses a layout that is not supported/);
});
