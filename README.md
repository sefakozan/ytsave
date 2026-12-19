<p align="right">
<a href="https://www.npmjs.com/package/ytsave"><img src="https://nodei.co/npm/ytsave.svg?data=d" alt="ytsave on npm"></a>
</p>

# ytsave — YouTube Video Downloader for Node.js

Download YouTube videos and playlists from the terminal or from a Node.js application. Save videos as MP4 or extract audio as MP3 or M4A. ytsave includes an interactive CLI and a JavaScript API with TypeScript definitions.

## Quick Start

Requires Node.js 18 or later.

```bash
npm install -g ytsave
ytsave "https://youtu.be/YE7VzlLtp-4"
```

The example saves an MP4 in the current directory. Run `ytsave` without arguments to enter a URL and choose the format, quality, and output folder interactively.

![ytsave showing the progress of a YouTube video download in macOS Terminal](./docs/cli-demo.png)

---

## Key Capabilities

- **Binary-free installation:** npm installation needs only Node.js. Standard single-video MP4 and M4A downloads use Node.js when YouTube offers a suitable ready-to-download stream.
- **Binaries on demand:** ytsave prepares verified `yt-dlp` and FFmpeg builds when needed for tasks such as playlist downloads, MP3 conversion, or merging video and audio.
- **No Python or Deno required:** Node.js is the only runtime you need to install.
- **Interactive CLI wizard:** Run `ytsave` without arguments for a guided, beginner-friendly prompt flow.
- **Video and audio formats:** Supports `mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, and `opus` with selectable video resolutions (`best`, `2160p` / `4k`, `1440p`, `1080p`, `720p`, `480p`, `360p`).
- **Smart playlist handling:** Distinguishes single video links carrying a `list=` parameter from full playlist URLs.
- **Typed Node.js API:** Returns structured file paths and metadata, supports `onProgress` callbacks, `AbortSignal` cancellation, `getVideoInfo()`, and ships full TypeScript definitions (`index.d.ts`) with zero npm dependencies.

---

## CLI Usage

Run `ytsave --help` for the full command reference.

### Download a YouTube Video as MP4

Request 1080p and save the video in the `./videos` folder.

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -f mp4 -q 1080p -o ./videos
```

### Extract MP3 Audio from a YouTube Video

Use `-f mp3` to save audio, or choose `-f m4a` for M4A output.

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -f mp3 -o ./music
```

### Download a YouTube Playlist

Pass a playlist URL to download the entire playlist. Use `--playlist-items` to select specific videos, or `-f mp3` to save the playlist as audio. Replace `PLAYLIST_ID` with the ID from your playlist URL.

```bash
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" -o ./videos
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" --playlist-items 1-5 -o ./videos
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" -f mp3 -o ./music
```

### Download Progress

The terminal bar shows the current file's percentage, downloaded size, speed, and time remaining when available. Playlists show the item number, such as `[2/8]`. Use `--quiet` to suppress progress and the download summary.

For standard downloads handled by yt-dlp, partial media and resume data are stored in ytsave's cache. Completed files go to the output folder. Retry with the same command to reuse a partial download when yt-dlp can resume it.

### Interactive Wizard

Run `ytsave` with no arguments to launch the step-by-step wizard (URL, format, resolution, and output folder):

```bash
ytsave
```

### Direct Commands

```bash
# Inspect video or playlist metadata without downloading
ytsave info "https://youtu.be/YE7VzlLtp-4"

# Update managed yt-dlp binary to the latest release
ytsave update

# Check binary paths and environment diagnostics
ytsave doctor
```

Use `ytsave --version` to check which release your shell is running. If it shows an older release, run `type -a ytsave` to check for multiple installations. Update with `npm install -g ytsave@latest`, then open a new terminal or run `rehash` in zsh.

### CLI Options

| Option | Description | Default |
| --- | --- | --- |
| `-f, --format <fmt>` | Output format (`mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, `opus`) | `mp4` |
| `-q, --quality <q>` | Quality (`best`, `2160p`, `1440p`, `1080p`, `720p`, `480p`, `360p`, `worst`) | `best` |
| `-o, --output <dir>` | Target output directory | `.` |
| `--playlist` | Download entire playlist when URL contains `list=` | `false` |
| `--no-playlist` | Force single-video download | — |
| `--playlist-items <spec>` | Specific playlist items (e.g. `1-5` or `1,3,7`) | — |
| `--subtitles [langs]` | Download subtitles (e.g. `tr,en`) | `en.*,tr.*` |
| `--embed-metadata` | Embed metadata tags into output file | `false` |
| `--embed-thumbnail` | Embed thumbnail cover into output file | `false` |
| `--cookies-from-browser <name>` | Authenticate using browser cookies (`chrome`, `firefox`, `safari`, `edge`, `brave`) | — |
| `--cookies <file>` | Path to Netscape `cookies.txt` file | — |
| `--proxy <url>` | HTTP/HTTPS/SOCKS proxy URL | — |
| `--quiet` | Suppress progress output | `false` |
| `--verbose` | Stream raw `yt-dlp` output | `false` |
| `-v, --version` | Print version | — |
| `-h, --help` | Show help text | — |

---

## Library Usage

Install ytsave as a Node.js library to download YouTube videos and playlists or retrieve their metadata in your application. The package includes TypeScript definitions.

```bash
npm install ytsave
```

```js
import {
  downloadVideo,
  downloadPlaylist,
  getVideoInfo,
} from "ytsave";

// 1. Download a single video with progress tracking
const result = await downloadVideo("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
  format: "mp4",
  quality: "1080p",
  output: "./videos",
  onProgress: ({ phase, percent, speedBytesPerSec }) => {
    if (phase === "downloading" && percent !== null) {
      console.log(`Progress: ${percent.toFixed(1)}%`);
    }
  },
});

console.log("Saved file:", result.filePath);

// 2. Download a playlist as MP3
const playlist = await downloadPlaylist("https://www.youtube.com/playlist?list=PL123456789", {
  format: "mp3",
  output: "./music",
});

console.log(`Downloaded ${playlist.files.length} tracks to ${playlist.outputDir}`);

// 3. Fetch video metadata without downloading
const info = await getVideoInfo("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
console.log(info.title, info.duration, info.availableResolutions);
```

### Cancellation with `AbortController`

```js
import { downloadVideo } from "ytsave";

const controller = new AbortController();
setTimeout(() => controller.abort(), 15_000);

await downloadVideo("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
  signal: controller.signal,
});
```

---

## Configuration & Environment Variables

| Variable | Description |
| --- | --- |
| `YTSAVE_BIN_DIR` | Custom directory for managed `yt-dlp` and `ffmpeg` binaries |
| `YTSAVE_YTDLP_PATH` | Explicit path to a custom `yt-dlp` executable |
| `YTSAVE_FFMPEG_PATH` | Explicit path to a custom `ffmpeg` executable or directory |

---

## Disclaimer

This project is provided for personal and educational use. Respect copyright laws and the Terms of Service of media platforms when downloading content.

## License

[Apache-2.0](./LICENSE)
