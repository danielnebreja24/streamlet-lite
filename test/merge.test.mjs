// node test/merge.test.mjs — merges ffmpeg-made fragmented MP4 tracks and checks the result with ffprobe.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexSource, merge } from "../engine/mp4.js";

const dir = mkdtempSync(join(tmpdir(), "streamlet-merge-"));
const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
const frag = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000"];

// 12 s video starting at 0, audio starting at 0 too; a second case shifts both by 10 s (as HLS does).
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25", "-t", "12", "-c:v", "libx264", "-g", "50", "-pix_fmt", "yuv420p",
  ...frag, join(dir, "video.mp4"));
ff("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "12", "-c:a", "aac", ...frag, join(dir, "audio.mp4"));
ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=sample_rate=44100", "-t", "8",
  "-c:v", "libx264", "-g", "25", "-pix_fmt", "yuv420p", "-c:a", "aac", "-output_ts_offset", "10", ...frag,
  join(dir, "muxed.mp4"));

const fileSource = (path) => {
  const data = readFileSync(path);
  return { size: data.length, read: async (offset, length) => new Uint8Array(data.subarray(offset, offset + length)) };
};
const run = async (names, out, durationSeconds = 0) => {
  const inputs = [];
  for (const name of names) {
    const source = fileSource(join(dir, name));
    inputs.push({ source, index: await indexSource(source) });
  }
  const chunks = [];
  await merge(inputs, { write: async (bytes) => chunks.push(bytes) }, { durationSeconds });
  writeFileSync(join(dir, out), Buffer.concat(chunks));
  return join(dir, out);
};
const probe = (path) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
  "format=duration:stream=codec_type,start_time,duration", "-of", "json", path]).toString());
const decodeErrors = (path) => execFileSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"],
  { stdio: ["ignore", "pipe", "pipe"] }).toString();

let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

const merged = await run(["video.mp4", "audio.mp4"], "merged.mp4", 12);
const info = probe(merged);
const types = info.streams.map((s) => s.codec_type).sort().join(",");
check("two inputs -> one file with audio+video", types === "audio,video", types);
check("duration about 12 s", Math.abs(Number(info.format.duration) - 12) < 0.6, info.format.duration);
check("decodes without errors", decodeErrors(merged) === "");

const rebased = await run(["muxed.mp4"], "rebased.mp4");
const info2 = probe(rebased);
const starts = info2.streams.map((s) => Number(s.start_time));
check("single muxed input rebased to start near 0", starts.every((s) => s < 0.2), starts.join(","));
check("single input keeps both streams", info2.streams.length === 2);
check("single input decodes", decodeErrors(rebased) === "");

rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
