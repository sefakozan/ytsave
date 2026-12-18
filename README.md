<p align="right">
<a href="https://www.npmjs.com/package/ytsave"><img src="https://nodei.co/npm/ytsave.svg?data=d"></a>
</p>

# ytsave

Download YouTube videos, playlists, and MP3 audio from your terminal. Requires Node.js 18 or newer.

```bash
npx ytsave "https://youtu.be/YE7VzlLtp-4"
```

This saves an MP4 in the current folder. Add `-f mp3` for audio or `-o ./videos` to choose a folder. Pass a playlist URL to download the playlist, or run `npx ytsave` for guided setup.

![ytsave terminal demo showing progress and the saved MP4 path](https://raw.githubusercontent.com/sefakozan/ytsave/main/docs/cli-demo.gif)

*The terminal demo uses a local sample stream.*

npm installs the CLI without downloading media tools. Supported single-video MP4 and M4A streams download directly in Node.js. MP3 conversion, playlists, and videos that need audio and video merged use tools that ytsave prepares on demand.

---

## Key Capabilities

- **Binary-free installation:** npm installation needs only Node.js. Standard single-video MP4 and M4A downloads use Node.js when YouTube offers a suitable ready-to-download stream.
- **Binaries on demand:** MP3 conversion, streams requiring audio/video merging, playlists, other formats, advanced yt-dlp options, and YouTube access or extraction failures use the existing binary path. Verified `yt-dlp` and `ffmpeg` / `ffprobe` builds are provisioned when needed.
- **No Python or Deno required:** Standalone binaries bundle their own runtime, and `ytsave` automatically wires Node.js to solve YouTube JS challenges.
- **Interactive CLI wizard:** Run `ytsave` without arguments for a guided, beginner-friendly prompt flow.
- **High-quality video & audio:** Supports `mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, and `opus` with selectable resolutions (`best`, `2160p` / `4k`, `1440p`, `1080p`, `720p`, `480p`, `360p`).
- **Smart playlist handling:** Distinguishes single video links carrying a `list=` parameter from full playlist URLs.
- **Typed Node.js API:** Returns structured file paths and metadata, supports `onProgress` callbacks, `AbortSignal` cancellation, `getVideoInfo()`, and ships full TypeScript definitions (`index.d.ts`) with zero npm dependencies.

---

## Quick Start

### Install Globally (CLI)

```bash
npm install -g ytsave
```

### Install Locally (Library)

```bash
npm install ytsave
```

> Requires **Node.js 18** or newer.

---

## CLI Usage

Run `ytsave --help` for commands and examples. Use `ytsave --version` to check which release your shell is running. If it shows the old help screen, run `type -a ytsave` to check for multiple installations. Update with `npm install -g ytsave@latest`, then open a new terminal or run `rehash` in zsh.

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
# Download best-quality MP4 to current directory
ytsave "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

# Download 1080p MP4 into ./videos
ytsave "https://www.youtube.com/watch?v=dQw4w9WgXcQ" -f mp4 -q 1080p -o ./videos

# Extract MP3 audio from a playlist into ./music
ytsave "https://www.youtube.com/playlist?list=PL123456789" -f mp3 -o ./music

# Download specific items from a playlist
ytsave "https://www.youtube.com/playlist?list=PL123456789" --playlist-items 1-5 -o ./videos

# Inspect video or playlist metadata without downloading
ytsave info "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

# Update managed yt-dlp binary to the latest release
ytsave update

# Check binary paths and environment diagnostics
ytsave doctor
```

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
