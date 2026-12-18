// Fragmented MP4 (ISO BMFF) indexing and merging.
//
// Every track file this extension stages is a fragmented MP4: an init part (ftyp + moov with mvex) and
// then moof/mdat fragments. merge() turns one or more of them into a single MP4:
//   * one moov holding every track, renumbered 1..n, with an mehd giving the total length;
//   * fragments from all inputs interleaved by time, their track IDs and sequence numbers rewritten;
//   * decode times rebased so the earliest track starts at zero (and audio stays in sync with video).
// Nothing is re-encoded and no sample data is touched, so it is fast and lossless.
//
// A source is { size, read(offset, length) -> Promise<Uint8Array> }; a sink is { write(Uint8Array) }.

const SKIPPED_TOP_LEVEL = new Set(["styp", "sidx", "ssix", "prft", "free", "skip", "mfra", "uuid", "emsg", "meta"]);

const u32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const u64 = (b, p) => (BigInt(u32(b, p)) << 32n) | BigInt(u32(b, p + 4));
function setU32(b, p, value) {
  b[p] = (value >>> 24) & 0xff;
  b[p + 1] = (value >>> 16) & 0xff;
  b[p + 2] = (value >>> 8) & 0xff;
  b[p + 3] = value & 0xff;
}
function setU64(b, p, value) {
  setU32(b, p, Number((value >> 32n) & 0xffffffffn));
  setU32(b, p + 4, Number(value & 0xffffffffn));
}
const typeAt = (b, p) => String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);

// Child boxes of b between start and end.
export function* boxes(b, start = 0, end = b.length) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(b, p);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = Number(u64(b, p + 8));
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) return;
    yield { type: typeAt(b, p + 4), start: p, size, header, payload: p + header, end: p + size };
    p += size;
  }
}

const find = (b, start, end, type) => {
  for (const box of boxes(b, start, end)) if (box.type === type) return box;
  return null;
};
const findAll = (b, start, end, type) => [...boxes(b, start, end)].filter((box) => box.type === type);

export function box(type, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  setU32(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let p = 8;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

// --- reading a source --------------------------------------------------------------------------

async function topLevelBox(source, offset) {
  if (offset + 8 > source.size) return null;
  const head = await source.read(offset, Math.min(16, source.size - offset));
  let size = u32(head, 0);
  let header = 8;
  if (size === 1) {
    size = Number(u64(head, 8));
    header = 16;
  } else if (size === 0) {
    size = source.size - offset;
  }
  if (size < header || offset + size > source.size) {
    throw new Error(`The saved video data is damaged near byte ${offset}.`);
  }
  return { type: typeAt(head, 4), start: offset, size, header, end: offset + size };
}

function trackOf(trak) {
  const tkhd = find(trak, 8, trak.length, "tkhd");
  const mdia = find(trak, 8, trak.length, "mdia");
  if (!tkhd || !mdia) throw new Error("A track in the video is missing its header.");
  const tkhdVersion = trak[tkhd.payload];
  const mdhd = find(trak, mdia.payload, mdia.end, "mdhd");
  const hdlr = find(trak, mdia.payload, mdia.end, "hdlr");
  if (!mdhd) throw new Error("A track in the video is missing its header.");
  const mdhdVersion = trak[mdhd.payload];
  return {
    id: u32(trak, tkhd.payload + (tkhdVersion === 1 ? 20 : 12)),
    timescale: u32(trak, mdhd.payload + (mdhdVersion === 1 ? 20 : 12)) || 1,
    handler: hdlr ? typeAt(trak, hdlr.payload + 8) : "",
    bytes: trak,
  };
}

function trafTimes(moof) {
  const out = [];
  for (const traf of findAll(moof, 8, moof.length, "traf")) {
    const tfhd = find(moof, traf.payload, traf.end, "tfhd");
    if (!tfhd) continue;
    const tfdt = find(moof, traf.payload, traf.end, "tfdt");
    let time = null;
    if (tfdt) time = moof[tfdt.payload] === 1 ? u64(moof, tfdt.payload + 4) : BigInt(u32(moof, tfdt.payload + 4));
    out.push({ trackId: u32(moof, tfhd.payload + 4), time });
  }
  return out;
}

// Reads the init part and the position of every fragment. Only moof boxes are loaded.
export async function indexSource(source) {
  let ftyp = null;
  let moov = null;
  const fragments = [];
  let offset = 0;
  let current = null; // the fragment being read: its moof and the mdat(s) after it
  let looseMdat = false; // sample data outside any fragment: an ordinary (progressive) MP4
  while (offset < source.size) {
    const top = await topLevelBox(source, offset);
    if (!top) break;
    if (top.type === "moof") {
      const moof = await source.read(top.start, top.size);
      current = { offset: top.start, size: top.size, moofSize: top.size, trafs: trafTimes(moof), hasMdat: false };
      fragments.push(current);
    } else if (top.type === "mdat") {
      if (current) {
        current.size = top.end - current.offset; // everything from moof to here, so data offsets stay valid
        current.hasMdat = true;
      } else {
        looseMdat = true;
      }
    } else if (current && !current.hasMdat && SKIPPED_TOP_LEVEL.has(top.type)) {
      // a box between moof and mdat (free, emsg...): kept inside the fragment
    } else {
      current = null;
      if (top.type === "ftyp" && !ftyp) ftyp = await source.read(top.start, top.size);
      // later moov copies (repeated in every piece) are dropped
      if (top.type === "moov" && !moov) moov = await source.read(top.start, top.size);
    }
    offset = top.end;
  }
  if (!moov) throw new Error("The video data has no header (moov).");
  const progressive = looseMdat || !find(moov, 8, moov.length, "mvex");
  return { ftyp, moov, fragments, progressive, size: source.size };
}

function parseMoov(moov) {
  const mvhd = find(moov, 8, moov.length, "mvhd");
  if (!mvhd) throw new Error("The video data has no header (moov).");
  const mvex = find(moov, 8, moov.length, "mvex");
  const tracks = findAll(moov, 8, moov.length, "trak").map((trak) => trackOf(moov.slice(trak.start, trak.end)));
  const trex = new Map();
  if (mvex) {
    for (const item of findAll(moov, mvex.payload, mvex.end, "trex")) {
      trex.set(u32(moov, item.payload + 4), moov.slice(item.start, item.end));
    }
  }
  return { mvhd: moov.slice(mvhd.start, mvhd.end), tracks, trex };
}

// --- merging ------------------------------------------------------------------------------------

function defaultTrex(trackId) {
  const payload = new Uint8Array(24);
  setU32(payload, 4, trackId);
  setU32(payload, 8, 1); // default_sample_description_index
  return box("trex", payload);
}

function patchTkhd(trak, newId) {
  const out = trak.slice();
  const tkhd = find(out, 8, out.length, "tkhd");
  setU32(out, tkhd.payload + (out[tkhd.payload] === 1 ? 20 : 12), newId);
  return out;
}

function patchMvhd(mvhd, nextTrackId, durationSeconds) {
  const out = mvhd.slice();
  const version = out[8];
  setU32(out, out.length - 4, nextTrackId);
  const timescale = u32(out, 8 + (version === 1 ? 20 : 12)) || 1000;
  const duration = Math.round(durationSeconds * timescale);
  if (durationSeconds > 0) {
    if (version === 1) setU64(out, 8 + 24, BigInt(duration));
    else setU32(out, 8 + 16, Math.min(duration, 0xffffffff));
  }
  return { mvhd: out, timescale };
}

function mehd(durationSeconds, timescale) {
  const payload = new Uint8Array(12);
  payload[0] = 1; // version 1: 64-bit duration
  setU64(payload, 4, BigInt(Math.round(durationSeconds * timescale)));
  return box("mehd", payload);
}

// Rewrites one fragment's moof in place: sequence number, track IDs, rebased decode time and, when the
// file uses absolute data offsets, the new position.
function patchMoof(bytes, moofSize, sequence, idMap, rebase, oldOffset, newOffset) {
  const mfhd = find(bytes, 8, moofSize, "mfhd");
  if (mfhd) setU32(bytes, mfhd.payload + 4, sequence);
  for (const traf of findAll(bytes, 8, moofSize, "traf")) {
    const tfhd = find(bytes, traf.payload, traf.end, "tfhd");
    if (!tfhd) continue;
    const oldId = u32(bytes, tfhd.payload + 4);
    const newId = idMap.get(oldId);
    if (newId === undefined) continue;
    setU32(bytes, tfhd.payload + 4, newId);
    const flags = (bytes[tfhd.payload + 1] << 16) | (bytes[tfhd.payload + 2] << 8) | bytes[tfhd.payload + 3];
    if (flags & 0x1) {
      const base = u64(bytes, tfhd.payload + 8);
      setU64(bytes, tfhd.payload + 8, base - BigInt(oldOffset) + BigInt(newOffset));
    }
    const shift = rebase.get(oldId) || 0n;
    const tfdt = find(bytes, traf.payload, traf.end, "tfdt");
    if (tfdt && shift) {
      if (bytes[tfdt.payload] === 1) {
        const value = u64(bytes, tfdt.payload + 4) - shift;
        setU64(bytes, tfdt.payload + 4, value < 0n ? 0n : value);
      } else {
        const value = BigInt(u32(bytes, tfdt.payload + 4)) - shift;
        setU32(bytes, tfdt.payload + 4, Number(value < 0n ? 0n : value));
      }
    }
  }
}

function fragmentSeconds(fragment, tracks, rebase) {
  let best = Infinity;
  for (const { trackId, time } of fragment.trafs) {
    if (time === null) continue;
    const track = tracks.get(trackId);
    if (!track) continue;
    const seconds = Number(time - (rebase.get(trackId) || 0n)) / track.timescale;
    if (seconds < best) best = seconds;
  }
  return best;
}

function estimateDuration(inputs) {
  let longest = 0;
  for (const input of inputs) {
    for (const track of input.tracks.values()) {
      const times = input.fragments.flatMap((fragment) => fragment.trafs)
        .filter((traf) => traf.trackId === track.id && traf.time !== null).map((traf) => Number(traf.time));
      if (times.length < 2) continue;
      const span = (times[times.length - 1] - times[0]) / track.timescale;
      longest = Math.max(longest, span * times.length / (times.length - 1));
    }
  }
  return longest;
}

// sources: indexed with indexSource() (pass { source, index }). Returns the number of bytes written.
export async function merge(inputs, sink, { durationSeconds = 0, onProgress } = {}) {
  if (!inputs.length) throw new Error("Nothing to save.");
  if (inputs.some((input) => input.index.progressive)) {
    if (inputs.length === 1) return copyWhole(inputs[0].source, sink, onProgress);
    throw new Error("This stream stores video and audio in a format that cannot be joined in the browser.");
  }

  // Track renumbering and per-track decode-time shift.
  let nextId = 1;
  const prepared = inputs.map(({ source, index }) => {
    const moov = parseMoov(index.moov);
    const idMap = new Map();
    const tracks = new Map();
    for (const track of moov.tracks) {
      idMap.set(track.id, nextId++);
      tracks.set(track.id, track);
    }
    return { source, index, moov, idMap, tracks, fragments: index.fragments };
  });

  let start = Infinity;
  for (const input of prepared) {
    for (const fragment of input.fragments.slice(0, 8)) {
      for (const { trackId, time } of fragment.trafs) {
        const track = input.tracks.get(trackId);
        if (track && time !== null) start = Math.min(start, Number(time) / track.timescale);
      }
    }
  }
  if (!Number.isFinite(start)) start = 0;
  for (const input of prepared) {
    input.rebase = new Map([...input.tracks.values()].map((track) => [track.id, BigInt(Math.floor(start * track.timescale))]));
  }

  const duration = durationSeconds || estimateDuration(prepared);
  const first = prepared[0];
  const { mvhd, timescale } = patchMvhd(first.moov.mvhd, nextId, duration);
  const traks = [];
  const trexes = [];
  for (const input of prepared) {
    for (const track of input.tracks.values()) {
      const newId = input.idMap.get(track.id);
      traks.push(patchTkhd(track.bytes, newId));
      const trex = input.moov.trex.get(track.id);
      if (trex) {
        const copy = trex.slice();
        setU32(copy, 12, newId);
        trexes.push(copy);
      } else {
        trexes.push(defaultTrex(newId));
      }
    }
  }
  const mvex = box("mvex", ...(duration > 0 ? [mehd(duration, timescale)] : []), ...trexes);
  const ftyp = first.index.ftyp || box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x36, 0, 0, 2, 0,
    0x69, 0x73, 0x6f, 0x36, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31])); // iso6, minor 512, iso6 isom mp41
  const moov = box("moov", mvhd, ...traks, mvex);
  await sink.write(ftyp);
  await sink.write(moov);
  let written = ftyp.length + moov.length;

  // Interleave by time, keeping each input's own order.
  const cursors = prepared.map(() => 0);
  const totalFragments = prepared.reduce((sum, input) => sum + input.fragments.length, 0);
  let sequence = 0;
  for (let done = 0; done < totalFragments; done++) {
    let pick = -1;
    let pickTime = Infinity;
    prepared.forEach((input, i) => {
      if (cursors[i] >= input.fragments.length) return;
      const time = fragmentSeconds(input.fragments[cursors[i]], input.tracks, input.rebase);
      if (pick === -1 || time < pickTime) {
        pick = i;
        pickTime = time;
      }
    });
    const input = prepared[pick];
    const fragment = input.fragments[cursors[pick]++];
    const bytes = await input.source.read(fragment.offset, fragment.size);
    patchMoof(bytes, fragment.moofSize, ++sequence, input.idMap, input.rebase, fragment.offset, written);
    await sink.write(bytes);
    written += bytes.length;
    onProgress?.(done + 1, totalFragments, written);
  }
  return written;
}

async function copyWhole(source, sink, onProgress) {
  const CHUNK = 8 * 1024 * 1024;
  for (let offset = 0; offset < source.size; offset += CHUNK) {
    await sink.write(await source.read(offset, Math.min(CHUNK, source.size - offset)));
    onProgress?.(offset, source.size, offset);
  }
  return source.size;
}

// What a piece of media is, from its first bytes.
export function sniff(bytes) {
  if (bytes.length >= 189 && bytes[0] === 0x47 && bytes[188] === 0x47) return "ts";
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "packed-audio"; // ID3
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return "packed-audio"; // ADTS
  if (bytes.length >= 8 && /^(ftyp|styp|moov|moof|sidx|mdat|free|emsg|prft)$/.test(typeAt(bytes, 4))) return "mp4";
  return "unknown";
}
