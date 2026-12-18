import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { box, boxes, indexSource, merge, sniff } from "../../engine/mp4.js";

// --- building synthetic MP4s ----------------------------------------------------------------------

const u8 = (...values) => new Uint8Array(values);
const be32 = (value) => u8((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
const be64 = (value) => {
  const big = BigInt(value);
  return new Uint8Array([...be32(Number(big >> 32n)), ...be32(Number(big & 0xffffffffn))]);
};
const zeros = (n) => new Uint8Array(n);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
};
const fullBox = (type, version, flags, ...parts) => box(type, u8(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff,
  flags & 0xff), ...parts);
const ascii = (text) => new TextEncoder().encode(text);

const ftyp = (brand = "isom") => box("ftyp", ascii(brand), be32(512), ascii("isomiso6"));
const mvhd = ({ version = 0, timescale = 1000, duration = 0, nextTrackId = 2 } = {}) => (version === 1
  ? fullBox("mvhd", 1, 0, be64(0), be64(0), be32(timescale), be64(duration), zeros(80), be32(nextTrackId))
  : fullBox("mvhd", 0, 0, be32(0), be32(0), be32(timescale), be32(duration), zeros(80), be32(nextTrackId)));
const tkhd = (id, version = 0) => (version === 1
  ? fullBox("tkhd", 1, 3, be64(0), be64(0), be32(id), zeros(4), be64(0), zeros(60))
  : fullBox("tkhd", 0, 3, be32(0), be32(0), be32(id), zeros(4), be32(0), zeros(60)));
const mdhd = (timescale, version = 0) => (version === 1
  ? fullBox("mdhd", 1, 0, be64(0), be64(0), be32(timescale), be64(0), zeros(4))
  : fullBox("mdhd", 0, 0, be32(0), be32(0), be32(timescale), be32(0), zeros(4)));
const hdlr = (handler) => fullBox("hdlr", 0, 0, be32(0), ascii(handler), zeros(12), u8(0));
const trak = ({ id, timescale, handler = "vide", tkhdVersion = 0, mdhdVersion = 0, withHdlr = true,
  withTkhd = true, withMdia = true }) => box("trak",
  ...(withTkhd ? [tkhd(id, tkhdVersion)] : []),
  ...(withMdia ? [box("mdia", mdhd(timescale, mdhdVersion), ...(withHdlr ? [hdlr(handler)] : []))] : []));
const trex = (id, defaultDuration = 0) => fullBox("trex", 0, 0, be32(id), be32(1), be32(defaultDuration), be32(0),
  be32(0));
// tracks: [{ id, timescale, handler, trex = true, ... }]
const moov = ({ tracks, mvhdOptions = {}, withMvex = true }) => box("moov", mvhd(mvhdOptions),
  ...tracks.map((track) => trak(track)),
  ...(withMvex ? [box("mvex", ...tracks.filter((track) => track.trex !== false).map((track) => trex(track.id)))] : []));
const tfhd = (id, baseOffset = null) => (baseOffset === null
  ? fullBox("tfhd", 0, 0x020000, be32(id)) // default-base-is-moof
  : fullBox("tfhd", 0, 0x000001, be32(id), be64(baseOffset)));
const tfdt = (time, version = 1) => (version === 1 ? fullBox("tfdt", 1, 0, be64(time)) : fullBox("tfdt", 0, 0, be32(time)));
const trun = () => fullBox("trun", 0, 0, be32(0));
// trafs: [{ id, time (null = no tfdt), tfdtVersion, baseOffset, noTfhd }]
const moof = ({ sequence = 1, trafs, withMfhd = true }) => box("moof",
  ...(withMfhd ? [fullBox("mfhd", 0, 0, be32(sequence))] : []),
  ...trafs.map((traf) => box("traf",
    ...(traf.noTfhd ? [] : [tfhd(traf.id, traf.baseOffset ?? null)]),
    ...(traf.time === null || traf.time === undefined ? [] : [tfdt(traf.time, traf.tfdtVersion ?? 1)]),
    trun())));
const mdat = (...payload) => box("mdat", u8(...payload));

const sourceOf = (bytes) => ({
  size: bytes.length,
  reads: [],
  async read(offset, length) {
    this.reads.push([offset, length]);
    return bytes.slice(offset, offset + length);
  },
});
const collect = () => {
  const chunks = [];
  return { chunks, write: async (bytes) => chunks.push(bytes), bytes: () => concat(...chunks) };
};

// --- reading the output back ----------------------------------------------------------------------

const u32At = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const u64At = (b, p) => (BigInt(u32At(b, p)) << 32n) | BigInt(u32At(b, p + 4));
const child = (b, parent, type) => [...boxes(b, parent.payload, parent.end)].find((item) => item.type === type);
const children = (b, parent, type) => [...boxes(b, parent.payload, parent.end)].filter((item) => item.type === type);
const top = (b) => [...boxes(b)];

// Summary of a merged file: track ids, next id, mehd, and per fragment: sequence + (trackId, time).
function describe(b) {
  const tops = top(b);
  const moovBox = tops.find((item) => item.type === "moov");
  const mvhdBox = child(b, moovBox, "mvhd");
  const mvhdVersion = b[mvhdBox.payload];
  const mvexBox = child(b, moovBox, "mvex");
  const mehdBox = child(b, mvexBox, "mehd");
  return {
    types: tops.map((item) => item.type),
    nextTrackId: u32At(b, mvhdBox.end - 4),
    mvhdTimescale: u32At(b, mvhdBox.payload + (mvhdVersion === 1 ? 20 : 12)),
    mvhdDuration: mvhdVersion === 1 ? u64At(b, mvhdBox.payload + 24) : BigInt(u32At(b, mvhdBox.payload + 16)),
    trackIds: children(b, moovBox, "trak").map((trakBox) => {
      const tk = child(b, trakBox, "tkhd");
      return u32At(b, tk.payload + (b[tk.payload] === 1 ? 20 : 12));
    }),
    trexIds: children(b, mvexBox, "trex").map((item) => u32At(b, item.payload + 4)),
    mehd: mehdBox ? u64At(b, mehdBox.payload + 4) : null,
    fragments: tops.filter((item) => item.type === "moof").map((moofBox) => {
      const mfhdBox = child(b, moofBox, "mfhd");
      return {
        start: moofBox.start,
        sequence: mfhdBox ? u32At(b, mfhdBox.payload + 4) : null,
        trafs: children(b, moofBox, "traf").map((trafBox) => {
          const tf = child(b, trafBox, "tfhd");
          const dt = child(b, trafBox, "tfdt");
          const flags = b[tf.payload + 3] & 1;
          return {
            id: u32At(b, tf.payload + 4),
            time: dt ? (b[dt.payload] === 1 ? u64At(b, dt.payload + 4) : BigInt(u32At(b, dt.payload + 4))) : null,
            base: flags ? u64At(b, tf.payload + 8) : null,
          };
        }),
      };
    }),
  };
}

async function mergeFiles(files, options) {
  const inputs = [];
  for (const file of files) {
    const source = sourceOf(file);
    inputs.push({ source, index: await indexSource(source) });
  }
  const sink = collect();
  const written = await merge(inputs, sink, options);
  const out = sink.bytes();
  assert.equal(written, out.length, "merge returns the number of bytes written");
  return { out, inputs };
}

// A video-only fragmented file: timescale 90000, fragments of 2 s starting at `startSeconds`.
const videoFile = ({ count = 3, startSeconds = 0, id = 1, timescale = 90000, extra = {} } = {}) => concat(
  ftyp(), moov({ tracks: [{ id, timescale, handler: "vide" }], ...extra }),
  ...Array.from({ length: count }, (_, i) => concat(
    moof({ sequence: i + 1, trafs: [{ id, time: (startSeconds + 2 * i) * timescale }] }), mdat(0xa0 + i))));
const audioFile = ({ count = 3, startSeconds = 0, id = 1, timescale = 48000 } = {}) => concat(
  ftyp(), moov({ tracks: [{ id, timescale, handler: "soun" }] }),
  ...Array.from({ length: count }, (_, i) => concat(
    moof({ sequence: i + 1, trafs: [{ id, time: (startSeconds + 2 * i + 1) * timescale, tfdtVersion: 0 }] }),
    mdat(0xb0 + i))));

// --- box / boxes ----------------------------------------------------------------------------------

test("box() writes the size and four-character type, then the parts", () => {
  const out = box("free", u8(1, 2), u8(3));
  assert.deepEqual(out, u8(0, 0, 0, 11, 0x66, 0x72, 0x65, 0x65, 1, 2, 3));
  assert.deepEqual(box("skip"), u8(0, 0, 0, 8, 0x73, 0x6b, 0x69, 0x70));
});

test("boxes() walks siblings with their offsets", () => {
  const data = concat(box("aaaa", u8(1)), box("bbbb"), box("cccc", u8(1, 2, 3)));
  assert.deepEqual(top(data).map(({ type, start, size, header, payload, end }) => [type, start, size, header, payload, end]),
    [["aaaa", 0, 9, 8, 8, 9], ["bbbb", 9, 8, 8, 17, 17], ["cccc", 17, 11, 8, 25, 28]]);
});

test("boxes() reads 64-bit sizes and size 0 (to the end)", () => {
  const large = concat(be32(1), ascii("mdat"), be64(20), u8(1, 2, 3, 4));
  const toEnd = concat(be32(0), ascii("mdat"), u8(9, 9, 9));
  const list = top(concat(large, toEnd));
  assert.deepEqual(list.map(({ type, size, header }) => [type, size, header]), [["mdat", 20, 16], ["mdat", 11, 8]]);
});

test("boxes() stops at damaged or truncated boxes instead of throwing", () => {
  assert.deepEqual(top(concat(box("aaaa"), be32(1), ascii("mdat"), u8(0, 0))).map((b) => b.type), ["aaaa"],
    "64-bit header cut short");
  assert.deepEqual(top(concat(box("aaaa"), be32(4), ascii("bad!"))).map((b) => b.type), ["aaaa"], "size < header");
  assert.deepEqual(top(concat(box("aaaa"), be32(100), ascii("long"))).map((b) => b.type), ["aaaa"], "runs past end");
  assert.deepEqual(top(concat(be32(1), ascii("mdat"), be64(10))).map((b) => b.type), [], "64-bit size < 16");
  assert.deepEqual(top(u8(0, 0, 0)), [], "fewer than 8 bytes");
  assert.deepEqual([...boxes(concat(box("aaaa"), box("bbbb")), 8)].map((b) => b.type), ["bbbb"], "start offset");
});

// --- sniff ----------------------------------------------------------------------------------------

test("sniff() recognises MPEG-TS, ID3/ADTS audio, MP4 boxes and gives up otherwise", () => {
  const ts = zeros(189);
  ts[0] = 0x47;
  ts[188] = 0x47;
  assert.equal(sniff(ts), "ts");
  assert.equal(sniff(ts.slice(0, 188)), "unknown", "one sync byte is not enough");
  const notTs = ts.slice();
  notTs[188] = 0;
  assert.equal(sniff(notTs), "unknown");
  assert.equal(sniff(ascii("ID3\u0004")), "packed-audio");
  assert.equal(sniff(u8(0xff, 0xf1, 0x50)), "packed-audio", "ADTS MPEG-4");
  assert.equal(sniff(u8(0xff, 0xf9)), "packed-audio", "ADTS MPEG-2");
  assert.equal(sniff(u8(0xff, 0xfb)), "unknown", "MP3 frame sync is not ADTS");
  for (const type of ["ftyp", "styp", "moov", "moof", "sidx", "mdat", "free", "emsg", "prft"]) {
    assert.equal(sniff(box(type)), "mp4", type);
  }
  assert.equal(sniff(box("abcd")), "unknown");
  assert.equal(sniff(ascii("ftyp")), "unknown", "too short");
  assert.equal(sniff(u8()), "unknown");
  assert.equal(sniff(ascii("#EXTM3U\n")), "unknown");
});

// --- indexSource ----------------------------------------------------------------------------------

test("indexSource() reads ftyp/moov and the position of every fragment, loading only moofs", async () => {
  const file = videoFile({ count: 3, startSeconds: 10 });
  const source = sourceOf(file);
  const index = await indexSource(source);
  assert.equal(index.progressive, false);
  assert.equal(index.size, file.length);
  assert.equal(top(index.ftyp)[0].type, "ftyp");
  assert.equal(top(index.moov)[0].type, "moov");
  assert.equal(index.fragments.length, 3);
  const moofs = top(file).filter((b) => b.type === "moof");
  index.fragments.forEach((fragment, i) => {
    assert.equal(fragment.offset, moofs[i].start);
    assert.equal(fragment.moofSize, moofs[i].size);
    assert.equal(fragment.size, moofs[i].size + 9, "moof plus its mdat");
    assert.equal(fragment.hasMdat, true);
    assert.deepEqual(fragment.trafs, [{ trackId: 1, time: BigInt((10 + 2 * i) * 90000) }]);
  });
  const fullReads = source.reads.filter(([, length]) => length > 16).map(([offset]) => offset);
  const mdats = top(file).filter((b) => b.type === "mdat").map((b) => b.start);
  assert.ok(mdats.every((offset) => !fullReads.includes(offset)), "sample data is never read");
});

test("indexSource() keeps boxes between moof and mdat inside the fragment", async () => {
  const fragment = concat(moof({ trafs: [{ id: 1, time: 0 }] }), box("free", u8(1, 2)), box("emsg"), mdat(1, 2, 3));
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }), fragment);
  const index = await indexSource(sourceOf(file));
  assert.equal(index.fragments.length, 1);
  assert.equal(index.fragments[0].size, fragment.length);
});

test("indexSource() ends a fragment at an unrelated box and drops repeated init parts", async () => {
  const init = concat(ftyp("dash"), moov({ tracks: [{ id: 1, timescale: 1000 }] }));
  const otherInit = concat(ftyp("msdh"), moov({ tracks: [{ id: 7, timescale: 1000 }] }));
  const file = concat(init,
    box("styp"), box("sidx"), moof({ trafs: [{ id: 1, time: 0 }] }), mdat(1), box("free"), // free after mdat: skipped
    otherInit, // a repeated init: ignored
    moof({ trafs: [{ id: 1, time: 1000 }] }), mdat(2));
  const index = await indexSource(sourceOf(file));
  assert.deepEqual(index.ftyp, ftyp("dash"));
  assert.deepEqual(index.moov, moov({ tracks: [{ id: 1, timescale: 1000 }] }));
  assert.equal(index.fragments.length, 2);
  assert.equal(index.fragments[0].size, top(moof({ trafs: [{ id: 1, time: 0 }] }))[0].size + 9);
});

test("indexSource() treats a moof without mdat as a fragment of just the moof", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }), moof({ trafs: [{ id: 1, time: 0 }] }));
  const index = await indexSource(sourceOf(file));
  assert.equal(index.fragments[0].hasMdat, false);
  assert.equal(index.fragments[0].size, index.fragments[0].moofSize);
});

test("indexSource() reads tfdt v0 and v1, and records null when tfdt or tfhd is missing", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }, { id: 2, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: 2 ** 33, tfdtVersion: 1 }, { id: 2, time: 77, tfdtVersion: 0 }] }), mdat(),
    moof({ trafs: [{ id: 1, time: null }, { id: 2, noTfhd: true, time: 5 }] }), mdat());
  const index = await indexSource(sourceOf(file));
  assert.deepEqual(index.fragments[0].trafs, [{ trackId: 1, time: 2n ** 33n }, { trackId: 2, time: 77n }]);
  assert.deepEqual(index.fragments[1].trafs, [{ trackId: 1, time: null }]);
});

test("indexSource() handles top-level 64-bit sizes and a final size-0 box", async () => {
  const large = concat(be32(1), ascii("free"), be64(24), zeros(8));
  const toEnd = concat(be32(0), ascii("mdat"), u8(1, 2, 3));
  const file = concat(ftyp(), large, moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: 0 }] }), toEnd);
  const index = await indexSource(sourceOf(file));
  assert.ok(index.moov);
  assert.equal(index.fragments[0].offset + index.fragments[0].size, file.length);
});

test("indexSource() ignores fewer than 8 trailing bytes", async () => {
  const file = concat(videoFile({ count: 1 }), u8(0, 0, 0));
  const index = await indexSource(sourceOf(file));
  assert.equal(index.fragments.length, 1);
});

test("indexSource() reports damage with the byte offset", async () => {
  const good = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }));
  await assert.rejects(indexSource(sourceOf(concat(good, be32(500), ascii("moof")))),
    new RegExp(`damaged near byte ${good.length}`));
  await assert.rejects(indexSource(sourceOf(concat(good, be32(3), ascii("moof")))), /damaged/);
  await assert.rejects(indexSource(sourceOf(concat(good, be32(1), ascii("moof"), be64(8)))), /damaged/);
});

test("indexSource() requires a moov", async () => {
  await assert.rejects(indexSource(sourceOf(concat(ftyp(), moof({ trafs: [{ id: 1, time: 0 }] }), mdat()))),
    /no header \(moov\)/);
  await assert.rejects(indexSource(sourceOf(u8())), /no header/);
});

test("indexSource() flags progressive files: no mvex, or sample data outside a fragment", async () => {
  const noMvex = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }], withMvex: false }), mdat(1, 2));
  assert.equal((await indexSource(sourceOf(noMvex))).progressive, true);
  const mdatFirst = concat(ftyp(), mdat(1), moov({ tracks: [{ id: 1, timescale: 1000 }] }));
  assert.equal((await indexSource(sourceOf(mdatFirst))).progressive, true);
  const noMvexNoData = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }], withMvex: false }));
  assert.equal((await indexSource(sourceOf(noMvexNoData))).progressive, true);
});

// --- merge ----------------------------------------------------------------------------------------

test("merge() needs at least one input", async () => {
  await assert.rejects(merge([], collect()), /Nothing to save/);
});

test("merge() copies a single progressive file unchanged, in chunks", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }], withMvex: false }), mdat(1, 2, 3));
  const source = sourceOf(file);
  const sink = collect();
  const progress = [];
  const written = await merge([{ source, index: await indexSource(source) }], sink,
    { onProgress: (...args) => progress.push(args) });
  assert.equal(written, file.length);
  assert.deepEqual(sink.bytes(), file);
  assert.deepEqual(progress, [[0, file.length, 0]]);
  // and without a progress callback
  const quiet = collect();
  await merge([{ source, index: await indexSource(source) }], quiet);
  assert.deepEqual(quiet.bytes(), file);
});

test("merge() copies a large progressive file in 8 MiB chunks", async () => {
  const size = 8 * 1024 * 1024 + 5;
  const source = { size, read: async (offset, length) => new Uint8Array(length).fill(offset ? 2 : 1) };
  const sink = collect();
  const progress = [];
  const written = await merge([{ source, index: { progressive: true } }], sink,
    { onProgress: (...args) => progress.push(args) });
  assert.equal(written, size);
  assert.deepEqual(sink.chunks.map((chunk) => chunk.length), [8 * 1024 * 1024, 5]);
  assert.deepEqual(progress.map(([done]) => done), [0, 8 * 1024 * 1024]);
});

test("merge() refuses to join a progressive file with another input", async () => {
  const progressive = { source: sourceOf(u8()), index: { progressive: true } };
  const fragmented = { source: sourceOf(u8()), index: { progressive: false } };
  await assert.rejects(merge([fragmented, progressive], collect()), /cannot be joined/);
});

test("merge() joins video and audio: renumbered tracks, interleaved by time, rebased to zero", async () => {
  // both start at 10 s (as HLS often does); audio fragments sit 1 s after each video fragment
  const video = videoFile({ count: 3, startSeconds: 10 });
  const audio = audioFile({ count: 3, startSeconds: 10, id: 1 });
  const progress = [];
  const { out } = await mergeFiles([video, audio], { onProgress: (...args) => progress.push(args) });
  const info = describe(out);
  assert.deepEqual(info.types, ["ftyp", "moov", "moof", "mdat", "moof", "mdat", "moof", "mdat", "moof", "mdat",
    "moof", "mdat", "moof", "mdat"]);
  assert.deepEqual(info.trackIds, [1, 2]);
  assert.deepEqual(info.trexIds, [1, 2]);
  assert.equal(info.nextTrackId, 3);
  assert.deepEqual(info.fragments.map((f) => f.sequence), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(info.fragments.map((f) => f.trafs.map(({ id, time }) => [id, time])), [
    [[1, 0n]], [[2, 48000n]], [[1, 180000n]], [[2, 144000n]], [[1, 360000n]], [[2, 240000n]],
  ]);
  // estimated duration: 3 fragments spanning 4 s -> 6 s, in the mvhd timescale (1000)
  assert.equal(info.mehd, 6000n);
  assert.equal(info.mvhdDuration, 6000n);
  assert.deepEqual(progress.map(([done, total]) => [done, total]), [[1, 6], [2, 6], [3, 6], [4, 6], [5, 6], [6, 6]]);
  assert.equal(progress[5][2], out.length);
  // sample data is carried over untouched and in the right order
  const mdatBytes = top(out).filter((b) => b.type === "mdat").map((b) => out[b.payload]);
  assert.deepEqual(mdatBytes, [0xa0, 0xb0, 0xa1, 0xb1, 0xa2, 0xb2]);
  // the output reads back as a valid fragmented file
  const again = await indexSource(sourceOf(out));
  assert.equal(again.progressive, false);
  assert.equal(again.fragments.length, 6);
});

test("merge() uses the duration it is given", async () => {
  const { out } = await mergeFiles([videoFile({ count: 2 })], { durationSeconds: 12.5 });
  const info = describe(out);
  assert.equal(info.mehd, 12500n);
  assert.equal(info.mvhdDuration, 12500n);
});

test("merge() writes no mehd and leaves the mvhd duration when the length is unknown", async () => {
  const { out } = await mergeFiles([videoFile({ count: 1 })]);
  const info = describe(out);
  assert.equal(info.mehd, null);
  assert.equal(info.mvhdDuration, 0n);
});

test("merge() handles a version-1 mvhd and a missing mvhd timescale", async () => {
  const v1 = videoFile({ count: 2, extra: { mvhdOptions: { version: 1, timescale: 600 } } });
  let info = describe((await mergeFiles([v1], { durationSeconds: 10 })).out);
  assert.equal(info.mvhdTimescale, 600);
  assert.equal(info.mvhdDuration, 6000n);
  assert.equal(info.mehd, 6000n);
  const zeroScale = videoFile({ count: 2, extra: { mvhdOptions: { timescale: 0 } } });
  info = describe((await mergeFiles([zeroScale], { durationSeconds: 2 })).out);
  assert.equal(info.mehd, 2000n, "falls back to 1000 per second");
});

test("merge() caps a 32-bit mvhd duration instead of wrapping", async () => {
  const file = videoFile({ count: 1, extra: { mvhdOptions: { timescale: 1_000_000 } } });
  const info = describe((await mergeFiles([file], { durationSeconds: 10_000 })).out);
  assert.equal(info.mvhdDuration, 0xffffffffn);
  assert.equal(info.mehd, 10_000_000_000n, "mehd is 64-bit and keeps the real value");
});

test("merge() adds a default ftyp when the input has none", async () => {
  const file = concat(moov({ tracks: [{ id: 1, timescale: 1000 }] }), moof({ trafs: [{ id: 1, time: 0 }] }), mdat(1));
  const { out } = await mergeFiles([file]);
  const first = top(out)[0];
  assert.equal(first.type, "ftyp");
  assert.equal(new TextDecoder().decode(out.slice(first.payload, first.payload + 4)), "iso6");
});

test("merge() keeps the input's ftyp", async () => {
  const { out } = await mergeFiles([videoFile({ count: 1 })]);
  assert.deepEqual(out.slice(0, ftyp().length), ftyp());
});

test("merge() writes a default trex for a track without one", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 4, timescale: 1000, trex: false }, { id: 5, timescale: 1000 }] }),
    moof({ trafs: [{ id: 4, time: 0 }, { id: 5, time: 0 }] }), mdat());
  const { out } = await mergeFiles([file]);
  const moovBox = top(out).find((b) => b.type === "moov");
  const trexes = children(out, child(out, moovBox, "mvex"), "trex");
  assert.deepEqual(trexes.map((t) => u32At(out, t.payload + 4)), [1, 2]);
  assert.equal(u32At(out, trexes[0].payload + 8), 1, "default sample description index");
  assert.equal(trexes[0].size, 32);
});

test("merge() accepts an index whose moov has no mvex at all", async () => {
  const bare = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }], withMvex: false }));
  const fragment = concat(moof({ trafs: [{ id: 1, time: 0 }] }), mdat(1));
  const file = concat(bare, fragment);
  const index = await indexSource(sourceOf(file));
  const sink = collect();
  await merge([{ source: sourceOf(file), index: { ...index, progressive: false,
    fragments: [{ offset: bare.length, size: fragment.length, moofSize: fragment.length - 9,
      trafs: [{ trackId: 1, time: 0n }] }] } }], sink);
  const info = describe(sink.bytes());
  assert.deepEqual(info.trexIds, [1]);
  assert.equal(info.fragments.length, 1);
});

test("merge() reads version-1 tkhd/mdhd, missing hdlr, and a zero mdhd timescale", async () => {
  const file = concat(ftyp(),
    moov({ tracks: [{ id: 9, timescale: 0, tkhdVersion: 1, mdhdVersion: 1, withHdlr: false }] }),
    moof({ trafs: [{ id: 9, time: 5 }] }), mdat(1),
    moof({ trafs: [{ id: 9, time: 7 }] }), mdat(2));
  const info = describe((await mergeFiles([file])).out);
  assert.deepEqual(info.trackIds, [1]);
  // timescale 0 is treated as 1, so start = 5 s and times rebase to 0 and 2
  assert.deepEqual(info.fragments.map((f) => f.trafs[0].time), [0n, 2n]);
  assert.equal(info.mehd, 4000n, "2 fragments 2 s apart -> 4 s");
});

test("merge() rejects a track without its header", async () => {
  const noTkhd = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000, withTkhd: false }] }));
  await assert.rejects(merge([{ source: sourceOf(noTkhd), index: await indexSource(sourceOf(noTkhd)) }], collect()),
    /missing its header/);
  const noMdia = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000, withMdia: false }] }));
  await assert.rejects(merge([{ source: sourceOf(noMdia), index: await indexSource(sourceOf(noMdia)) }], collect()),
    /missing its header/);
});

test("merge() rejects a track whose media header (mdhd) is missing, with a clear message", async () => {
  const noMdhd = concat(ftyp(), box("moov", mvhd(), box("trak", tkhd(1), box("mdia", hdlr("vide"))),
    box("mvex", trex(1))));
  await assert.rejects(merge([{ source: sourceOf(noMdhd), index: await indexSource(sourceOf(noMdhd)) }], collect()),
    /missing its header/);
});

test("merge() rejects a moov without a movie header (mvhd), with a clear message", async () => {
  const noMvhd = concat(ftyp(), box("moov", trak({ id: 1, timescale: 1000 }), box("mvex", trex(1))));
  await assert.rejects(merge([{ source: sourceOf(noMvhd), index: await indexSource(sourceOf(noMvhd)) }], collect()),
    /no header/);
});

test("merge() moves absolute base data offsets to the fragment's new position", async () => {
  const init = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }));
  const firstMoof = moof({ trafs: [{ id: 1, time: 0, baseOffset: 0 }] });
  const firstOffset = init.length;
  const patchedFirst = moof({ trafs: [{ id: 1, time: 0, baseOffset: firstOffset + firstMoof.length + 8 }] });
  const secondOffset = init.length + patchedFirst.length + 9;
  const second = moof({ trafs: [{ id: 1, time: 1000, baseOffset: secondOffset + firstMoof.length + 8 }] });
  const file = concat(init, patchedFirst, mdat(0x11), second, mdat(0x22));
  const { out } = await mergeFiles([file]);
  const info = describe(out);
  const outMdats = top(out).filter((b) => b.type === "mdat");
  info.fragments.forEach((fragment, i) => {
    assert.equal(fragment.trafs[0].base, BigInt(outMdats[i].payload), "base still points at this fragment's data");
    assert.equal(out[Number(fragment.trafs[0].base)], [0x11, 0x22][i]);
  });
});

test("merge() leaves fragments without a decode time alone and starts at zero", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: null }] }), mdat(1),
    moof({ trafs: [{ id: 1, time: null }] }), mdat(2));
  const info = describe((await mergeFiles([file])).out);
  assert.deepEqual(info.fragments.map((f) => [f.sequence, f.trafs[0].time]), [[1, null], [2, null]]);
  assert.equal(info.mehd, null);
});

test("merge() leaves decode times unchanged when the earliest already starts at zero", async () => {
  const info = describe((await mergeFiles([videoFile({ count: 2, startSeconds: 0 })])).out);
  assert.deepEqual(info.fragments.map((f) => f.trafs[0].time), [0n, 180000n]);
});

test("merge() ignores trafs of tracks the moov does not declare", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: 3000 }, { id: 42, time: 0 }] }), mdat(1),
    moof({ trafs: [{ id: 42, time: 1 }] }), mdat(2),
    moof({ trafs: [{ id: 1, time: 5000 }] }), mdat(3));
  const info = describe((await mergeFiles([file])).out);
  // the stray track neither sets the start (3 s) nor is renumbered or rebased
  assert.deepEqual(info.fragments.map((f) => f.trafs.map(({ id, time }) => [id, time])),
    [[[1, 0n], [42, 0n]], [[42, 1n]], [[1, 2000n]]]);
});

test("merge() keeps an input's own order when a fragment has no usable time", async () => {
  const a = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: null }] }), mdat(0xa1),
    moof({ trafs: [{ id: 1, time: 0 }] }), mdat(0xa2));
  const b = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ trafs: [{ id: 1, time: 500 }] }), mdat(0xb1));
  const { out } = await mergeFiles([a, b]);
  const order = top(out).filter((x) => x.type === "mdat").map((x) => out[x.payload]);
  // a's first fragment has no time (Infinity) so b goes first; ties never reorder a's own fragments
  assert.deepEqual(order, [0xb1, 0xa1, 0xa2]);
});

test("merge() prefers the earlier input on equal times", async () => {
  const a = videoFile({ count: 1, timescale: 1000 });
  const b = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000, handler: "soun" }] }),
    moof({ trafs: [{ id: 1, time: 0 }] }), mdat(0xbb));
  const { out } = await mergeFiles([a, b]);
  const order = top(out).filter((x) => x.type === "mdat").map((x) => out[x.payload]);
  assert.deepEqual(order, [0xa0, 0xbb]);
});

test("merge() clamps decode times that would go negative after rebasing (v0 and v1 tfdt)", async () => {
  // the start is taken from the first 8 fragments; a later one earlier than that is clamped to 0
  const frags = [];
  for (let i = 0; i < 8; i++) frags.push(moof({ trafs: [{ id: 1, time: 10000 + i * 1000 }] }), mdat(i));
  frags.push(moof({ trafs: [{ id: 1, time: 2000, tfdtVersion: 1 }] }), mdat(8));
  frags.push(moof({ trafs: [{ id: 1, time: 3000, tfdtVersion: 0 }] }), mdat(9));
  frags.push(moof({ trafs: [{ id: 1, time: 12000, tfdtVersion: 0 }] }), mdat(10));
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }), ...frags);
  const info = describe((await mergeFiles([file], { durationSeconds: 20 })).out);
  const times = info.fragments.map((f) => f.trafs[0].time);
  assert.deepEqual(times.slice(0, 3), [0n, 1000n, 2000n]);
  assert.deepEqual(times.slice(8), [0n, 0n, 2000n]);
});

test("merge() tolerates a moof without mfhd", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000 }] }),
    moof({ withMfhd: false, trafs: [{ id: 1, time: 0 }] }), mdat(1));
  const info = describe((await mergeFiles([file])).out);
  assert.equal(info.fragments[0].sequence, null);
  assert.equal(info.fragments[0].trafs[0].id, 1);
});

test("merge() skips a traf without tfhd when patching", async () => {
  const file = concat(ftyp(), moov({ tracks: [{ id: 3, timescale: 1000 }] }),
    moof({ trafs: [{ noTfhd: true, time: 9 }, { id: 3, time: 1000 }] }), mdat(1));
  const { out } = await mergeFiles([file]);
  const moofBox = top(out).find((b) => b.type === "moof");
  const trafs = children(out, moofBox, "traf");
  assert.equal(child(out, trafs[0], "tfhd"), undefined);
  const tfdtBox = child(out, trafs[0], "tfdt");
  assert.equal(u64At(out, tfdtBox.payload + 4), 9n, "untouched");
  assert.equal(u32At(out, child(out, trafs[1], "tfhd").payload + 4), 1);
});

test("merge() renumbers several tracks across several inputs in order", async () => {
  const muxed = concat(ftyp(), moov({ tracks: [{ id: 2, timescale: 1000 }, { id: 1, timescale: 1000, handler: "soun" }] }),
    moof({ trafs: [{ id: 2, time: 0 }, { id: 1, time: 0 }] }), mdat(1));
  const subs = concat(ftyp(), moov({ tracks: [{ id: 1, timescale: 1000, handler: "text" }] }),
    moof({ trafs: [{ id: 1, time: 0 }] }), mdat(2));
  const info = describe((await mergeFiles([muxed, subs])).out);
  assert.deepEqual(info.trackIds, [1, 2, 3]);
  assert.equal(info.nextTrackId, 4);
  assert.deepEqual(info.fragments.map((f) => f.trafs.map((t) => t.id)), [[1, 2], [3]]);
});

// --- real ffmpeg-made fixtures (optional: only when `node test/fixtures.mjs` has run) -------------

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const hasFixtures = existsSync(join(FIXTURES, "hls-fmp4", "init.mp4")) && existsSync(join(FIXTURES, "dash",
  "init-stream0.m4s"));

test("merge() of a real HLS fMP4 init + segments indexes every fragment", { skip: !hasFixtures && "fixtures not built" },
  async () => {
    const dir = join(FIXTURES, "hls-fmp4");
    const segments = ["seg000.m4s", "seg001.m4s", "seg002.m4s", "seg003.m4s", "seg004.m4s"]
      .filter((name) => existsSync(join(dir, name)));
    const file = concat(readFileSync(join(dir, "init.mp4")), ...segments.map((name) => readFileSync(join(dir, name))));
    const index = await indexSource(sourceOf(file));
    assert.equal(index.progressive, false);
    assert.ok(index.fragments.length >= segments.length);
    const { out } = await mergeFiles([file]);
    const again = await indexSource(sourceOf(out));
    assert.equal(again.fragments.length, index.fragments.length);
    const first = again.fragments.flatMap((f) => f.trafs).filter((t) => t.time !== null);
    assert.ok(first.length && first.some((t) => t.time === 0n), "rebased to start at zero");
  });

test("merge() of real DASH video + audio gives one file with two tracks", { skip: !hasFixtures && "fixtures not built" },
  async () => {
    const dir = join(FIXTURES, "dash");
    const track = (n) => {
      const parts = [readFileSync(join(dir, `init-stream${n}.m4s`))];
      for (let i = 1; existsSync(join(dir, `chunk-stream${n}-${String(i).padStart(5, "0")}.m4s`)); i++) {
        parts.push(readFileSync(join(dir, `chunk-stream${n}-${String(i).padStart(5, "0")}.m4s`)));
      }
      return concat(...parts);
    };
    const { out, inputs } = await mergeFiles([track(0), track(1)]);
    const info = describe(out);
    assert.deepEqual(info.trackIds, [1, 2]);
    assert.equal(info.fragments.length, inputs.reduce((sum, input) => sum + input.index.fragments.length, 0));
    assert.deepEqual(info.fragments.map((f) => f.sequence), info.fragments.map((_, i) => i + 1));
  });
