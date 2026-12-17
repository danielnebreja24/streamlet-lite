// node fixtures.mjs — builds test streams with ffmpeg into test/fixtures (not shipped with the extension).
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes as bytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const ff = (cwd, ...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd });
const SECONDS = "20";
const video = (size) => ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=25`];
const audio = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"];
const h264 = ["-c:v", "libx264", "-preset", "veryfast", "-g", "50", "-pix_fmt", "yuv420p"];
const aac = ["-c:a", "aac", "-b:a", "96k"];
const dir = (name) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};

rmSync(root, { recursive: true, force: true });

// 1. HLS, MPEG-TS, master with 360p and 720p renditions (audio muxed into each).
{
  const out = dir("hls-ts");
  ff(out, ...video("1280x720"), ...audio, "-t", SECONDS,
    "-filter_complex", "[0:v]split=2[a][b];[a]scale=640:360[v0];[b]copy[v1]",
    "-map", "[v0]", "-map", "1:a", "-map", "[v1]", "-map", "1:a", ...h264, ...aac,
    "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
    "-var_stream_map", "v:0,a:0 v:1,a:1", "-master_pl_name", "master.m3u8", "-hls_segment_filename", "v%v/seg%03d.ts",
    "v%v/index.m3u8");
}

// 2. HLS, fragmented MP4 (EXT-X-MAP), single media playlist.
{
  const out = dir("hls-fmp4");
  ff(out, ...video("640x360"), ...audio, "-t", SECONDS, ...h264, ...aac,
    "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg%03d.m4s", "index.m3u8");
}

// 3. HLS, MPEG-TS, AES-128 encrypted.
{
  const out = dir("hls-aes");
  writeFileSync(join(out, "key.bin"), bytes(16));
  writeFileSync(join(out, "keyinfo.txt"), `key.bin\n${join(out, "key.bin")}\n`);
  ff(out, ...video("640x360"), ...audio, "-t", SECONDS, ...h264, ...aac,
    "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_key_info_file", "keyinfo.txt",
    "-hls_segment_filename", "seg%03d.ts", "index.m3u8");
}

// 4. HLS with a separate audio rendition (EXT-X-MEDIA), as many streaming sites do.
{
  const out = dir("hls-altaudio");
  ff(out, ...video("640x360"), ...audio, "-t", SECONDS, "-map", "0:v", "-map", "1:a", ...h264, ...aac,
    "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
    "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud,default:yes", "-master_pl_name", "master.m3u8",
    "-hls_segment_filename", "s%v/seg%03d.ts", "s%v/index.m3u8");
}

// 5. DASH, separate video and audio, SegmentTemplate + SegmentTimeline.
{
  const out = dir("dash");
  ff(out, ...video("640x360"), ...audio, "-t", SECONDS, "-map", "0:v", "-map", "1:a", ...h264, ...aac,
    "-f", "dash", "-seg_duration", "4", "-use_timeline", "1", "-use_template", "1",
    "-adaptation_sets", "id=0,streams=v id=1,streams=a", "manifest.mpd");
}

// 6. A hostile DASH manifest: one timeline entry claiming a billion repeats.
{
  const out = dir("dash-bomb");
  writeFileSync(join(out, "manifest.mpd"), `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period><AdaptationSet contentType="video" mimeType="video/mp4">
    <SegmentTemplate media="seg-$Number$.m4s" initialization="init.mp4" timescale="1000">
      <SegmentTimeline><S t="0" d="1" r="999999999"/></SegmentTimeline>
    </SegmentTemplate>
    <Representation id="v" bandwidth="1000" width="640" height="360"/>
  </AdaptationSet></Period>
</MPD>`);
}

// 7. A stream the server only serves with the page's Referer (copy of hls-fmp4 under /protected/).
execFileSync("cp", ["-R", join(root, "hls-fmp4"), join(root, "protected")]);

console.log(`Fixtures written to ${root}`);
