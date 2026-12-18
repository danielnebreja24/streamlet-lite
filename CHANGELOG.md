# Changelog

All notable changes to Streamlet Lite are listed here. Versions follow the `version` field in `manifest.json`.

## 0.1.0 — 2026-12-18

First release.

- Saves HLS (`.m3u8`) and DASH (`.mpd`) streams as one MP4, entirely inside the browser. Nothing else to install.
- HLS: MPEG-TS and fragmented-MP4 pieces, master playlists, separate audio tracks, byte-range playlists, AES-128 encryption.
- DASH: `SegmentTemplate` (number or timeline), `SegmentList`, and one file per track. Separate video and audio are joined.
- Stream quality setting (Best available down to Smallest file) and automatic connection count.
- Toolbar popup with progress, speed, time left and Cancel. Saves continue after the popup closes.
- **Save video** button when hovering over a video, and **Download all**.
- Replays the page's `Referer`/`Origin` for streams that need them, on the extension's own requests only.
- Refuses DRM-protected and live streams with a clear message.
- Public pages can't make the extension fetch from your local network.
- Works in Chrome, Edge, Brave, Opera, Vivaldi and Arc (version 116+) on Windows, macOS and Linux.
