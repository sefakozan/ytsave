<p align="right">
<a href="https://www.npmjs.com/package/ytsave"><img src="https://nodei.co/npm/ytsave.svg?data=d" alt="ytsave on npm"></a>
</p>

# ytsave

Download YouTube videos, playlists, and audio (`MP4`, `MP3`, `M4A`, and more) straight from your terminal or Node.js app. Works out of the box on **macOS**, **Windows**, and **Linux** — no Python or manual FFmpeg setup required.

![ytsave showing the progress of a YouTube video download in macOS Terminal](./docs/cli-demo.png)

## Install

Requires **Node.js 18** or newer.

```bash
npm install -g ytsave
```

## Quick Start

**Guided mode (easiest):** Run `ytsave` with no arguments and follow the prompts to paste a link and pick the format, quality, and output folder.

```bash
ytsave
```

**One-line download:** Pass any YouTube video or playlist link directly.

```bash
ytsave "https://youtu.be/YE7VzlLtp-4"
```

---

## Common Examples

**Save MP4 video in a specific quality (`1080p`, `4k`, `720p`, `best`):**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -q 1080p -o ./videos
```

**Extract MP3 or M4A audio:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -f mp3 -o ./music
ytsave "https://youtu.be/YE7VzlLtp-4" -f m4a -o ./music
```

**Download a playlist (full list or selected items):**

```bash
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" -o ./videos
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" --playlist-items 1-5 -f mp3 -o ./music
```

**Include subtitles, metadata, or cover art:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" --subtitles en,tr --embed-metadata --embed-thumbnail
```

---

## Pause, Resume & Continue Downloads

While a download is running in the terminal:

- **`Space`** — Pause the download. Press **`Space`** again to resume immediately.
- **`Ctrl+C`** (**`Control+C`** on macOS) — Cancel the download.

**Resume a cancelled download:** Partial progress is saved automatically. Run the download again with the **same format** and `ytsave` continues from where it left off instead of starting over.

---

## CLI Options

| Option | Description | Default |
| --- | --- | --- |
| `-f, --format <fmt>` | `mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, `opus` | `mp4` |
| `-q, --quality <q>` | `best`, `4k` (`2160p`), `1440p`, `1080p`, `720p`, `480p`, `360p`, `320k`, `worst` | `best` |
| `-o, --output <dir>` | Folder to save downloaded files | `.` |
| `--playlist` | Download the whole playlist when a link includes `list=` | `false` |
| `--no-playlist` | Download only the single video | — |
| `--playlist-items <range>` | Choose playlist items (e.g. `1-5` or `1,3,7`) | — |
| `--subtitles [langs]` | Download subtitles (e.g. `en,tr`) | `en.*,tr.*` |
| `--embed-metadata` | Embed title/artist metadata into the file | `false` |
| `--embed-thumbnail` | Embed video thumbnail as cover art | `false` |
| `--cookies-from-browser <name>` | Use browser login (`chrome`, `firefox`, `safari`, `edge`, `brave`) | — |
| `--cookies <file>` | Path to a Netscape `cookies.txt` file | — |
| `--proxy <url>` | HTTP/HTTPS/SOCKS proxy URL | — |
| `--quiet` | Hide progress output | `false` |
| `--verbose` | Show raw `yt-dlp` output | `false` |
| `-v, --version` | Show installed version | — |
| `-h, --help` | Show help | — |

### Helper Commands

```bash
ytsave info "https://youtu.be/YE7VzlLtp-4"   # View title, duration, and available qualities
ytsave update                                # Update managed media tools
ytsave doctor                                # Check environment and tool paths
```

To update `ytsave` itself, run `npm install -g ytsave@latest`.

---

## Node.js & TypeScript API

Use `ytsave` inside your own JavaScript or TypeScript project (zero npm dependencies, built-in `.d.ts` types):

```bash
npm install ytsave
```

```js
import {
  downloadVideo,
  downloadPlaylist,
  getVideoInfo,
  PauseController,
} from "ytsave";

// Download a video with live progress, pause/resume, and cancellation support
const pauseController = new PauseController();
const abortController = new AbortController();

const video = await downloadVideo("https://youtu.be/YE7VzlLtp-4", {
  format: "mp4",
  quality: "1080p",
  output: "./videos",
  pauseController,
  signal: abortController.signal,
  onProgress: ({ phase, percent }) => {
    if (phase === "downloading" && percent !== null) {
      console.log(`${percent.toFixed(1)}%`);
    }
  },
});

console.log("Saved to:", video.filePath);

// Download a playlist as MP3
const playlist = await downloadPlaylist("https://www.youtube.com/playlist?list=PLAYLIST_ID", {
  format: "mp3",
  output: "./music",
});

// Fetch video or playlist info without downloading
const info = await getVideoInfo("https://youtu.be/YE7VzlLtp-4");
console.log(info.title, info.availableResolutions);
```

---

## Disclaimer

For personal and educational use only. Please respect copyright laws and platform Terms of Service.

## License

[Apache-2.0](./LICENSE)
