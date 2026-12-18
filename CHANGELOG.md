# Changelog

All notable changes to Streamlet Lite are listed here. Versions follow the `version` field in `manifest.json`.

## 0.1.2 — 2026-12-18

### Security
- A public video server could redirect a save to an address on your own computer or local network (for example `http://192.168.1.1/`). The extension refused the answer, but the request had already been sent. Such redirects are now blocked by the browser before anything is sent.

### Changed
- On public pages, streams at a bare IPv6 address, an address containing `user:password@`, or a name ending in a dot are no longer saved. Real public streams practically never use these.
- If the browser will not accept the rules that keep a save away from your local network, the save now stops before downloading anything.

## 0.1.1 — 2026-12-18

### Fixed
- A public page could make the extension fetch loopback or local-network addresses written in the old IPv4-compatible IPv6 form, such as `http://[::127.0.0.1]/`.
- A save cancelled before it started still downloaded every piece before stopping.
- If updating the progress display failed, one piece could be silently left out of the saved video.
- An MP4 missing its track or movie header now fails with a clear message instead of a raw error.
- The popup could show an unfinished percentage over a save that had already finished.
- A save started while the popup was loading the job list could disappear from the list.

### Added
- Automated tests on every push and pull request to `main`: unit, regression, integration, smoke (on the release zip) and end-to-end in Chromium, with a coverage check.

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
