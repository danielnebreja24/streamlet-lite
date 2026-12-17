# Streamlet Lite

A browser extension that finds the video and audio on a page and saves it, including HLS (`.m3u8`) and DASH (`.mpd`) streams joined into one MP4. It works on Windows, macOS and Linux with **nothing else to install**: everything happens inside the browser.

It is the zero-setup version of Streamlet. It needs no helper program, ffmpeg or Terminal.

## Install (any OS, any Chromium browser)

1. Download this folder (or the release `.zip`, then unzip it) and keep it somewhere permanent.
2. Open the extensions page: `chrome://extensions` in Chrome, `edge://extensions` in Edge, `brave://extensions` in Brave.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `streamlet-lite` folder (the one containing `manifest.json`).
5. Pin Streamlet Lite to the toolbar.

It needs Chrome, Edge, Brave, Opera, Vivaldi or Arc, version 116 or later. Firefox is not supported.

To update, replace the folder's files and click **Reload** on the extension's card.

## Use

Play the video, then click the Streamlet Lite icon. The popup lists what the page loaded:

- **Save MP4** on a stream fetches its pieces over several connections and joins them into one MP4 in your Downloads folder.
- **Download** on an ordinary file hands it to the browser's own download manager.
- **Download all** saves everything listed. A stream's quality versions and audio tracks are skipped once its master playlist is saved, so nothing is saved twice.
- Hovering over a video shows a **Save video** button that saves the page's main stream without opening the popup.

Saves keep running after the popup closes. The popup shows progress, speed and time left, and each save can be cancelled.

Settings:
- **Stream quality**: the highest version at or below the cap is chosen, never upscaled.
- **Connections**: **Automatic** starts at 8, grows to 24 while the host keeps answering, and halves when it refuses.

## What works

- HLS with MPEG-TS or fragmented-MP4 pieces, master playlists with several qualities, separate audio tracks, byte-range playlists, and AES-128 encryption.
- DASH with `SegmentTemplate` (number or timeline), `SegmentList`, or one file per track. Separate video and audio are joined into one file.
- Streams that only play with the page's `Referer`/`Origin`: the extension sends the same values the page's player sent.

Nothing is re-encoded. The video keeps the stream's own quality, and saving is limited by your connection, not your computer.

## What does not

- **DRM-protected** streams (Netflix, Disney+, most paid services) and live streams are refused with a message.
- **YouTube** plays through its own format, not a playlist, so it is not supported.
- There is **no compression or format conversion**. Streams in codecs other than H.264/HEVC and AAC (for example VP9 or AV1) are still saved, but QuickTime may not open them. VLC and the browser can.
- Only the first part of a multi-part DASH stream (for example, one with ads between parts) is saved.
- The extension sends no cookies when fetching stream pieces. A stream that needs you to be logged in may fail. Ordinary files use the browser's downloads, which do send cookies.

While a stream is being saved, it needs about **twice its size in free disk space**: the pieces, then the joined file. The extra copy is deleted when the save finishes.

## Permissions

| Permission | Why |
|---|---|
| Read and change data on all websites | To notice video and audio requests on any site, and to fetch stream pieces from the video's server. |
| `webRequest` | To see which media a page loads (read-only, nothing is blocked or changed). |
| `declarativeNetRequestWithHostAccess` | To add the page's `Referer`/`Origin` to this extension's own piece requests, and to no other request. |
| `offscreen` | A hidden page where the joining happens, so it continues after the popup closes. |
| `downloads` | To save the finished file to your Downloads folder. |
| `storage`, `unlimitedStorage` | Settings and the list of saves; space to assemble a large video on disk. |
| `notifications` | "MP4 ready" when a save finishes. |

**Privacy:** nothing is sent anywhere except to the video's own servers, and nothing leaves your computer. The extension does not copy cookies or login headers. Only a page on your own machine or network can make it fetch from your local network.

Only save videos you own or have permission to download.

## Development

The extension is plain JavaScript with no build step. `vendor/mux.min.js` is [mux.js](https://github.com/videojs/mux.js) 6.3.0 (Apache-2.0, see `vendor/mux.js-LICENSE`) and turns MPEG-TS into MP4. Everything else is in this folder:

```
background.js     detection, job list, downloads, header rules
offscreen.js      the save engine (plan → fetch → decrypt → stage → merge)
engine/net.js     parallel fetching with adaptive connection count and retries
engine/hls.js     HLS master/media playlist parsing
engine/dash.js    DASH manifest parsing
engine/mp4.js     fragmented-MP4 indexing and merging of tracks
engine/store.js   temporary files in the browser's private file system
content.js        page scanning and the hover button
popup.*           the toolbar popup
```

Tests need Node.js 20+ and ffmpeg (for building test streams only):

```
cd test
npm install
npx playwright install chromium
node fixtures.mjs        # builds test streams with ffmpeg
node hosts.test.mjs      # private-address rules
node merge.test.mjs      # MP4 merging, checked with ffprobe
node e2e.mjs             # loads the extension in Chromium and saves every test stream
node large.mjs 10        # a 10-minute, ~600 MB stream end to end
```
