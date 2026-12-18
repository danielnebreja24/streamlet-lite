# Streamlet Lite

[![CI](https://github.com/danielnebreja24/streamlet-lite/actions/workflows/ci.yml/badge.svg)](https://github.com/danielnebreja24/streamlet-lite/actions/workflows/ci.yml)

**Save the videos you're watching in your browser as ordinary MP4 files.**

Streamlet Lite is a small add-on for your web browser. When you watch a video on a website, it notices the video and lets you save it to your computer with one click. The file lands in your **Downloads** folder and plays in any normal video player.

- Works on **Windows, Mac and Linux**.
- **Nothing else to install.** No extra programs and no typing commands.
- **Free, and private.** It doesn't send anything to us or anyone else.

### ⬇️ [Download Streamlet Lite (streamlet-lite.zip)](https://github.com/danielnebreja24/streamlet-lite/releases/latest/download/streamlet-lite.zip)

Then follow the [install guide](#2-install-it-about-2-minutes) for your computer.

> Only save videos you own or have permission to download.

---

## Contents

1. [What you need](#1-what-you-need)
2. [Install it (about 2 minutes)](#2-install-it-about-2-minutes): [Windows](#windows) · [Mac](#mac) · [Linux](#linux)
3. [Save a video](#3-save-a-video) and [find it on your computer](#find-your-saved-video)
4. [Settings](#4-settings)
5. [Which videos it can and can't save](#5-which-videos-it-can-and-cant-save)
6. [Problems and fixes](#6-problems-and-fixes)
7. [Update or remove it](#7-update-or-remove-it)
8. [Privacy and permissions](#8-privacy-and-permissions)
9. [For developers](#9-for-developers)
10. [License](#10-license)

---

## 1. What you need

- One of these browsers: **Google Chrome, Microsoft Edge, Brave, Opera, Vivaldi or Arc**, version 116 or newer. If you've updated your browser in the last couple of years, you're fine.
  *Firefox and Safari are not supported.*
- Some free space on your computer: **about twice the size of the video you're saving**. For example, a 1 GB video needs about 2 GB free while it's saving. The extra copy is deleted automatically when the save finishes.

---

## 2. Install it (about 2 minutes)

Streamlet Lite isn't in the Chrome Web Store, so you add it by hand. It's safe and you only do it once.

**First, download it:** click **[streamlet-lite.zip](https://github.com/danielnebreja24/streamlet-lite/releases/latest/download/streamlet-lite.zip)**. It saves to your **Downloads** folder. *(All versions are on the [Releases page](https://github.com/danielnebreja24/streamlet-lite/releases).)*

> Use this download, not GitHub's green **Code → Download ZIP** button. That one includes developer files and unzips to a folder with a different name.

**Pick your computer and follow that guide from top to bottom:**

- 🪟 [Windows](#windows)
- 🍎 [Mac](#mac)
- 🐧 [Linux](#linux)

All three end the same way: a **Streamlet Lite** icon next to your browser's address bar.

### Your browser's extensions page

In each guide you'll open your browser's extensions page. Copy the address for your browser, paste it into the address bar at the top of the browser, and press **Enter**:

| Browser | Address to paste |
|---|---|
| Google Chrome or Chromium | `chrome://extensions` |
| Microsoft Edge | `edge://extensions` |
| Brave | `brave://extensions` |
| Opera | `opera://extensions` |
| Vivaldi | `vivaldi://extensions` |
| Arc *(Windows and Mac only)* | `arc://extensions` |

---

### Windows

**Step 1: Check your free space** *(optional)*
1. Open **File Explorer**: click the yellow folder icon on the taskbar, or press **Windows key + E**.
2. Click **This PC** on the left.
3. Under **Devices and drives**, look at **Local Disk (C:)**. It shows how much space is free. You need about twice the size of the videos you plan to save.

**Step 2: Unzip the download**
1. Open your **Downloads** folder in File Explorer.
2. **Right-click** `streamlet-lite.zip` and choose **Extract All…**.
3. Click **Extract**. A new folder called **`streamlet-lite`** opens.
   *If you got a folder instead of a `.zip`, skip this step.*

**Step 3: Move the folder somewhere permanent**
1. Make sure the folder has a file called **`manifest.json`** directly inside it. If you only see another `streamlet-lite` folder inside, open it: that inner one is the folder you want.
2. Drag the `streamlet-lite` folder into **Documents** (on the left side of File Explorer).
   It's now at `C:\Users\YourName\Documents\streamlet-lite`.

> ⚠️ Don't delete or move this folder later. The browser uses it every time it starts, so if the folder goes away, the extension stops working.

**Step 4: Open the extensions page**
Open Chrome, Edge or another supported browser, paste its address from the [table above](#your-browsers-extensions-page) into the address bar, and press **Enter**.

**Step 5: Turn on Developer mode**
- **Chrome, Brave, Opera, Vivaldi, Arc:** click the **Developer mode** switch in the **top-right** corner.
- **Edge:** click the **Developer mode** switch on the **left side** of the page. If you don't see it, click **☰** (top-left) first.

**Step 6: Load the folder**
1. Click **Load unpacked**. It appears at the top-left after Developer mode is on.
2. A folder window opens. Click **Documents** on the left, then click **`streamlet-lite` once** to select it. Don't double-click it.
3. Click **Select Folder**.
4. A **Streamlet Lite** card appears on the page. ✅

**Step 7: Pin it to the toolbar**
1. Click the **puzzle-piece icon** 🧩 at the right of the address bar.
2. Click the **pin** 📌 next to **Streamlet Lite**.

> If Chrome later shows **"Disable developer mode extensions"** when it starts, click **Cancel** or close the message (the ✕). Don't click Disable.

You're ready: go to [Save a video](#3-save-a-video).

---

### Mac

**Step 1: Check your free space** *(optional)*
1. Click the **Apple menu ** at the top-left of the screen and choose **System Settings**.
2. Click **General**, then **Storage**. The bar at the top shows how much space is free.
   *On older Macs: Apple menu  → **About This Mac** → **Storage**.*

**Step 2: Unzip the download**
1. Open **Finder** (the blue smiling face in the Dock) and click **Downloads** on the left.
2. **Double-click** `streamlet-lite.zip`. A folder called **`streamlet-lite`** appears next to it.
   *If you got a folder instead of a `.zip`, skip this step.*

**Step 3: Move the folder somewhere permanent**
1. Make sure the folder has a file called **`manifest.json`** directly inside it. If you only see another `streamlet-lite` folder inside, use that inner one.
2. Drag the `streamlet-lite` folder onto **Documents** in Finder's left sidebar.

> ⚠️ Don't delete or move this folder later. The browser uses it every time it starts, so if the folder goes away, the extension stops working.

**Step 4: Open the extensions page**
Open Chrome, Edge, Brave, Arc or another supported browser (**not Safari**), paste its address from the [table above](#your-browsers-extensions-page) into the address bar, and press **Return**.

**Step 5: Turn on Developer mode**
- **Chrome, Brave, Opera, Vivaldi, Arc:** click the **Developer mode** switch in the **top-right** corner.
- **Edge:** click the **Developer mode** switch on the **left side** of the page.

**Step 6: Load the folder**
1. Click **Load unpacked**.
2. A Finder window opens. Click **Documents** in the sidebar, then click **`streamlet-lite` once** to highlight it. Don't open it.
3. Click **Select** (some browsers say **Open**).
4. A **Streamlet Lite** card appears on the page. ✅

**Step 7: Pin it to the toolbar**
1. Click the **puzzle-piece icon** 🧩 at the right of the address bar.
2. Click the **pin** 📌 next to **Streamlet Lite**.

You're ready: go to [Save a video](#3-save-a-video).

---

### Linux

These steps use the standard **Files** app found on Ubuntu, Fedora, Mint and most other versions of Linux. On other desktops the menus are named slightly differently, but the steps are the same.

**Step 1: Check your free space** *(optional)*
Open the **Files** app. The free space shows at the bottom of the window or in the sidebar under **Other Locations**. You can also open the **Disks** app (or **Disk Usage Analyzer**).

**Step 2: Unzip the download**
1. In **Files**, open your **Downloads** folder.
2. **Right-click** `streamlet-lite.zip` and choose **Extract** (or **Extract Here**). A folder called **`streamlet-lite`** appears.
   *If you got a folder instead of a `.zip`, skip this step.*

**Step 3: Move the folder somewhere permanent**
1. Make sure the folder has a file called **`manifest.json`** directly inside it. If you only see another `streamlet-lite` folder inside, use that inner one.
2. Drag the `streamlet-lite` folder into **Documents** (or your **Home** folder).

> ⚠️ Don't delete or move this folder later. The browser uses it every time it starts, so if the folder goes away, the extension stops working.
>
> **Ubuntu users:** keep the folder inside your **Home** folder, for example in Documents. Browsers installed from the Ubuntu Software store (Snap) can't open folders outside your Home folder.

**Step 4: Open the extensions page**
Open Chrome, Chromium, Brave, Edge, Opera or Vivaldi (**not Firefox**), paste its address from the [table above](#your-browsers-extensions-page) into the address bar, and press **Enter**.

**Step 5: Turn on Developer mode**
- **Chrome, Chromium, Brave, Opera, Vivaldi:** click the **Developer mode** switch in the **top-right** corner.
- **Edge:** click the **Developer mode** switch on the **left side** of the page.

**Step 6: Load the folder**
1. Click **Load unpacked**.
2. A file window opens. Click **Documents** (or **Home**) on the left, then click **`streamlet-lite` once** to highlight it. Don't open it.
3. Click **Select** (or **Open**) at the top-right of the window.
4. A **Streamlet Lite** card appears on the page. ✅

**Step 7: Pin it to the toolbar**
1. Click the **puzzle-piece icon** 🧩 at the right of the address bar.
2. Click the **pin** 📌 next to **Streamlet Lite**.

You're ready: go to [Save a video](#3-save-a-video).

---

## 3. Save a video

### The quick way: the "Save video" button

1. Go to the page with the video and **press play**.
2. Move your mouse over the video. A **Save video** button appears on top of it.
3. Click it. The video saves in the background.

### The full way: the toolbar popup

1. Go to the page with the video and **press play**. Let it play for a few seconds. *Streamlet Lite only sees a video once the page starts loading it.*
2. Click the **Streamlet Lite icon** in your toolbar. A small window lists the videos and sounds it found on the page.
3. Next to the one you want, click:
   - **Save MP4** for streaming videos. The video arrives in many small pieces, and this joins them into one MP4 file.
   - **Download** for ordinary files. These go through your browser's normal download list.
4. Watch the progress. The window shows the percentage, speed and time left.
5. When it's done, a **"MP4 ready"** message pops up. The file is in your **Downloads** folder.

**Good to know:**
- **You can close the popup.** The save keeps going in the background. Reopen the popup at any time to check on it.
- **To stop a save**, click **Cancel** next to it. Any half-saved pieces are deleted.
- **To save everything on the page**, click **Download all**. If a video comes in several qualities, only one copy is saved, not one per quality.
- **Which one do I pick?** If you see several entries, pick the one with the video's title, or the one marked as a playlist. Other entries are often different qualities or audio tracks of the same video.
- Keep the browser open until the save finishes. You can use other tabs while you wait.

### Find your saved video

Saved videos go to your **Downloads** folder. The quickest way on any computer: press the shortcut below in your browser to open its download list, then click **Show in folder** (Windows and Linux) or **Show in Finder** (Mac) under the file. If the shortcut does nothing in your browser, open the browser's menu (**⋮** or **…** at the top-right) and choose **Downloads**.

| | Open the browser's download list | Open the Downloads folder yourself |
|---|---|---|
| 🪟 **Windows** | **Ctrl + J** | Press **Windows key + E** for File Explorer, then click **Downloads** on the left. |
| 🍎 **Mac** | **⌘ Command + Shift + J** | Open **Finder** and click **Downloads** in the sidebar, or click the Downloads stack in the Dock. |
| 🐧 **Linux** | **Ctrl + J** | Open the **Files** app and click **Downloads** on the left. |

To watch it, **double-click** the file. It opens in your computer's video player:
- **Windows:** Media Player (or Movies & TV).
- **Mac:** QuickTime Player.
- **Linux:** the Videos app or another installed player.

---

## 4. Settings

The settings are at the bottom of the popup window.

**Stream quality**: how sharp the saved video should be when a site offers several qualities.

| Choice | What it means |
|---|---|
| Best available | The sharpest version, and the biggest file. *(Default)* |
| Up to 4K / 2K / 1080p / 720p / 480p | The best version at or below that level. Lower means a smaller file. |
| Smallest file | The lowest quality, and the smallest file. |

The video is never made sharper than the original, and it's saved exactly as the site sends it.

**Connections**: how many pieces are downloaded at the same time.

- **Automatic** *(recommended)* starts at 8, speeds up while the site allows it, and slows down if the site pushes back.
- **Always 16 / 32 / 64** sets a fixed maximum. A high number can be faster, but some sites may block you for a while. If saves fail, go back to Automatic.

---

## 5. Which videos it can and can't save

### Usually works ✅
- Most videos on news sites, blogs, course and learning platforms, and many video players across the web.
- Videos that stream in small pieces (these appear as **Save MP4**).
- Ordinary video and audio files (these appear as **Download**).
- Videos with separate sound tracks: the picture and sound are joined into one file.
- Some videos with basic protection that only play on their own website.

### Doesn't work ❌
- **Paid streaming services** such as Netflix, Disney+, Prime Video and Spotify. These use copy protection (DRM). You'll see *"This stream is DRM-protected and cannot be saved."*
- **YouTube.** It uses its own system, so Streamlet Lite can't save its videos.
- **Live broadcasts** that are still in progress.
- **Videos that need you to be logged in** may fail, because Streamlet Lite doesn't use your login when it downloads the pieces.
- For **videos with ads in the middle**, sometimes only the part before the first ad is saved.

### About playing the saved file
Most saved videos play everywhere. If a video won't play, or plays sound without picture, install the free **[VLC media player](https://www.videolan.org/)**, which plays almost anything. Or simply drag the file into your browser window.

- 🪟 **Windows:** if Media Player says it needs an extension (codec) to play the file, use VLC. To always open videos in VLC, right-click the file → **Open with** → **Choose another app** → **VLC** → tick **Always**.
- 🍎 **Mac:** QuickTime can't open a few newer formats. Right-click the file → **Open With** → **VLC**.
- 🐧 **Linux:** some versions of Linux (Ubuntu, Fedora) leave out common video formats at first. Install VLC from your software store (**Ubuntu Software**, **Software** or **Software Manager**) and open the file with it: right-click → **Open With…** → **VLC**.

Streamlet Lite doesn't shrink or convert videos.

---

## 6. Problems and fixes

| What you see | What to do |
|---|---|
| **"No downloadable video or audio sources found."** | Press **play** on the video, wait a few seconds, then click the icon again. |
| **"Play the video first so Streamlet Lite can detect its stream."** | Same as above: play the video, then try again. |
| **"The video server denied access (HTTP 403)."** | The video's link expired. **Reload the page**, play the video again, then save. |
| **"The server sent something that is not video."** | Reload the page, play the video, and try again. |
| **"Could not reach the video server."** | Check your internet connection, then try again. |
| **"Not enough free disk space…"** | Free up space. You need about twice the video's size. Or choose a lower **Stream quality**. |
| **"This stream is DRM-protected…"** | The video is copy-protected and can't be saved. |
| **"This is a live stream…"** | Live broadcasts can't be saved while they're live. Try again after the broadcast ends, if the site offers a replay. |
| **"Streamlet Lite was updated. … click Reload…"** | Open your extensions page (see [the address table](#your-browsers-extensions-page)), click the **Reload** ↻ arrow on the Streamlet Lite card, then reopen the popup. |
| **Saves often fail or are slow** | Set **Connections** back to **Automatic**. |
| **The Streamlet Lite icon is missing** | Click the puzzle-piece icon 🧩 and pin it (Step 7 of the [install guide](#2-install-it-about-2-minutes)). |
| **The extension disappeared or shows an error** | The `streamlet-lite` folder was probably moved or deleted. Put it back, or [install it again](#2-install-it-about-2-minutes). |
| **The saved file won't play, or has sound but no picture** | Open it with VLC or in your browser (see [About playing the saved file](#about-playing-the-saved-file)). |
| **"Load unpacked" says "Manifest file is missing"** | You picked the wrong folder. Choose the `streamlet-lite` folder that has `manifest.json` directly inside it (Step 3 of the [install guide](#2-install-it-about-2-minutes)). |
| **"Load unpacked" button is missing** | Turn on **Developer mode** first (Step 5). |
| **I can't find the saved video** | See [Find your saved video](#find-your-saved-video). |

---

## 7. Update or remove it

**To update:**
1. Download the newest [streamlet-lite.zip](https://github.com/danielnebreja24/streamlet-lite/releases/latest/download/streamlet-lite.zip) and unzip it. Copy its files into your existing `streamlet-lite` folder, replacing the old ones. Keep the folder in the same place.
2. Open your extensions page (see [the address table](#your-browsers-extensions-page)).
3. Click the **Reload** ↻ arrow on the Streamlet Lite card.

**To remove:**
1. Open your extensions page.
2. Click **Remove** on the Streamlet Lite card.
3. You can then delete the `streamlet-lite` folder. Videos you already saved stay in your Downloads folder.

---

## 8. Privacy and permissions

**In plain words:** Streamlet Lite only talks to the website the video comes from. It doesn't send your data anywhere, it has no account, and it doesn't track you. It doesn't copy your passwords, cookies or login details.

When you install it, your browser lists the permissions it asks for. Here's why it needs each one:

| What the browser says | Why Streamlet Lite needs it |
|---|---|
| Read and change data on all websites | To notice videos on any site you visit, show the **Save video** button, and download the video's pieces from the site. |
| See which files a page loads (`webRequest`) | To find the video. It only looks and never blocks or changes anything. |
| Change request details (`declarativeNetRequestWithHostAccess`) | Some sites only send a video if they know which page asked for it. Streamlet Lite adds that page's address to its **own** requests, and to nothing else. |
| Run a hidden background page (`offscreen`) | Joins the pieces into one video, so saving continues after you close the popup. |
| Manage downloads (`downloads`) | Puts the finished file in your Downloads folder. |
| Store data (`storage`, `unlimitedStorage`) | Remembers your settings and the list of saves, and holds the video pieces temporarily while it joins them. |
| Show notifications (`notifications`) | Shows "MP4 ready" when a save finishes. |

The full [privacy policy](PRIVACY.md) has more detail.

**Safety:** a website on the internet can't use Streamlet Lite to reach devices on your home or office network. Only a page that is itself on your own computer or network can do that.

---

## 9. For developers

The extension is plain JavaScript with no build step. `vendor/mux.min.js` is [mux.js](https://github.com/videojs/mux.js) 6.3.0 (Apache-2.0, see `vendor/mux.js-LICENSE`) and turns MPEG-TS into MP4.

**Formats supported:** HLS with MPEG-TS or fragmented-MP4 segments, master playlists, separate audio renditions, byte-range playlists and AES-128 encryption. DASH with `SegmentTemplate` (number or timeline), `SegmentList`, or one file per track (separate video and audio are muxed into one file). Nothing is re-encoded. The page's `Referer`/`Origin` is replayed on segment requests through a session header rule. No cookies are sent with segment requests, and DRM and live streams are refused. Only the first period of multi-period DASH is saved.

```
manifest.json     extension manifest (MV3, Chromium 116+)
background.js     detection, job list, downloads, header rules
offscreen.js      the save engine (plan → fetch → decrypt → stage → merge)
engine/net.js     parallel fetching with adaptive connection count and retries
engine/hls.js     HLS master/media playlist parsing
engine/dash.js    DASH manifest parsing
engine/mp4.js     fragmented-MP4 indexing and merging of tracks
engine/hosts.js   private/local-network address rules
engine/store.js   temporary files in the origin private file system
engine/util.js    shared helpers
content.js        page scanning and the hover button
title.js          turns the page title into the video's file name
popup.*           the toolbar popup
```

### Tests

Every push to `main` and every pull request into `main` runs the full test suite on GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

| Kind | Where | What it checks |
|---|---|---|
| Unit | `test/unit/` | Every file of the extension on its own, with the browser's APIs simulated: playlist parsing, MP4 merging, fetching and retries, temporary files, the background worker, the save engine, the popup and the page script. |
| Regression | `test/regression/` | Bugs and security holes that were fixed once, so they can't come back. |
| Coverage | all of the above | Fails if line, branch, function or statement coverage of the extension's code drops below the limits in `.c8rc.json`. |
| Integration | `test/merge.test.mjs` | Merges real video files and checks the result with ffprobe. |
| Smoke | `test/smoke.mjs` | Builds the release zip, loads that copy in Chromium, opens the popup and saves one stream. |
| End-to-end | `test/e2e.mjs` | Loads the extension in Chromium and saves every kind of test stream, including cancel, Download all, the hover button and the local-network guard. |

To run them yourself you need Node.js 22+, and ffmpeg for the browser tests (it builds the test streams):

```
cd test
npm install
npx playwright install chromium
npm run coverage         # unit + regression tests with the coverage report (coverage/index.html)
npm run fixtures         # builds test streams with ffmpeg
npm run test:integration # MP4 merging, checked with ffprobe
npm run test:smoke       # the release zip loads and works
npm run test:e2e         # saves every test stream in Chromium
npm test                 # all of the above
npm run test:large       # a 10-minute, ~600 MB stream end to end (not run in CI)
```

To build the release download, run `scripts/package.sh`. It writes `dist/streamlet-lite.zip`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the release steps, and [CHANGELOG.md](CHANGELOG.md) for what changed in each version. Report security problems privately as described in [SECURITY.md](SECURITY.md).

---

## 10. License

Streamlet Lite is free and open source under the [MIT License](LICENSE). It includes [mux.js](https://github.com/videojs/mux.js), which is under the Apache License 2.0 (see `vendor/mux.js-LICENSE`).
