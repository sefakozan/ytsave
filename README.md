<p align="right">
<a href="https://www.npmjs.com/package/ytsave"><img src="https://nodei.co/npm/ytsave.svg?data=d" alt="ytsave on npm"></a>
</p>

# ytsave

**English** · [Türkçe](https://github.com/sefakozan/ytsave/blob/main/README.tr.md)

Download YouTube videos, playlists, and audio (`MP4`, `MP3`, `M4A`, and more) straight from your terminal or Node.js app. Works out of the box on **macOS**, **Windows**, and **Linux** with no extra setup.

![ytsave showing the progress of a YouTube video download in macOS Terminal](./docs/cli-downloading.png)
![ytsave showing the status of a paused YouTube video in the macOS Terminal](./docs/cli-paused.png)

## Install

Requires **Node.js 18** or newer.

```bash
npm install -g ytsave
```

## Quick Start

**Interactive mode (easiest):** Run `ytsave` with no arguments and follow the prompts to paste a link and pick the format, quality, and output folder.

```bash
ytsave
```

**Single command:** Pass any video or playlist link directly.

```bash
ytsave "https://youtu.be/YE7VzlLtp-4"
```

---

## Usage Examples

**Save an MP4 video in a specific quality (`1080p`, `4k`, `720p`, `best`):**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -q 1080p -o ./videos
```

**Extract MP3 or M4A audio:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -f mp3 -o ./music
ytsave "https://youtu.be/YE7VzlLtp-4" -f m4a -o ./music
```

**Download a playlist (full list or selected range):**

```bash
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" -o ./videos
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" --playlist-items 1-5 -f mp3 -o ./music
```

**Include subtitles, metadata tags, and cover art:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" --subtitles en,tr --embed-metadata --embed-thumbnail
```

---

## MP4 playback

At the same resolution, ytsave prefers H.264 video and AAC audio for player compatibility. Some resolutions, especially 1440p and 4K, are only available in VP9 or AV1. When that happens, ytsave keeps the resolution. If QuickTime shows a running timer with no picture, try the existing file in VLC. You can also try `-q 1080p` in a different output folder for a better chance of getting H.264.

## Pause, Resume & Continue Downloads

While a download is running in the terminal:

- **`Space`** — Pause the download. Press **`Space`** again to resume immediately.
- **`Ctrl+C`** (**`Control+C`** on macOS) — Cancel the download.

**Resume within 24 hours.** If you cancel or close the terminal, run the same command again with the same video, format, quality and output directory. If the stream is still available, ytsave continues where it stopped. After 24 hours, the download starts from scratch.

### Download cache

**Scheduled cleanup is off by default.** Starting a download from the CLI or Node.js API removes expired partial files and their metadata. If you never start another download, those files stay on disk until you run `--now` or enable scheduled cleanup. Active downloads, paused downloads and completed files are preserved.

| Command | Effect |
| --- | --- |
| `ytsave cleanup --status` | Show the saved setting for the current cache. |
| `ytsave cleanup --now` | Remove partial downloads inactive for at least 24 hours without changing the setting. |
| `ytsave cleanup --enable` | Save your preference and schedule cleanup for pending and future downloads. |
| `ytsave cleanup --disable` | Turn off scheduling and remove the task and helper. Keep partial downloads. |

When enabled, a temporary user task checks the cache **once an hour**. The resume window ends after 24 hours of inactivity. The next hourly check removes expired partial files and their metadata, usually within 24–25 hours of the last activity.

The task uses launchd on macOS, Task Scheduler on Windows or a systemd user timer on Linux. It removes itself when no downloads remain. Your preference stays enabled for future downloads. Node.js must remain available. Sleep, shutdown or signing out may delay cleanup. Set `YTSAVE_AUTO_CLEANUP=0` to prevent new tasks in the current session.

**Upgrading from 3.4.1?** If you enabled scheduled cleanup, your next download updates the schedule to hourly. Run `ytsave cleanup --enable` to apply the change immediately. To remove a task left by 3.4.0, run `ytsave cleanup --disable`.

---

## CLI Options

| Option | Description | Default |
| --- | --- | --- |
| `-f, --format <fmt>` | Output format (`mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, `opus`) | `mp4` |
| `-q, --quality <q>` | Quality (`best`, `4k` / `2160p`, `1440p`, `1080p`, `720p`, `480p`, `360p`, `320k`, `worst`) | `best` |
| `-o, --output <dir>` | Folder to save downloaded files | `.` |
| `--playlist` | Download the full playlist when a link includes `list=` | `false` |
| `--no-playlist` | Download only the single video | — |
| `--playlist-items <range>` | Select specific playlist items (e.g. `1-5` or `1,3,7`) | — |
| `--subtitles [langs]` | Download subtitles (e.g. `en,tr`) | `en.*,tr.*` |
| `--embed-metadata` | Embed title/artist metadata into the file | `false` |
| `--embed-thumbnail` | Embed video thumbnail as cover art | `false` |
| `--cookies-from-browser <name>` | Use browser session (`chrome`, `firefox`, `safari`, `edge`, `brave`) | — |
| `--cookies <file>` | Path to a Netscape `cookies.txt` file | — |
| `--proxy <url>` | HTTP/HTTPS/SOCKS proxy URL | — |
| `--quiet` | Hide progress output | `false` |
| `--verbose` | Show raw `yt-dlp` output | `false` |
| `-v, --version` | Print installed version | — |
| `-h, --help` | Show help screen | — |

### Helper Commands

```bash
ytsave info "https://youtu.be/YE7VzlLtp-4"   # View title, duration, and available resolutions
ytsave update                                # Update download tools
ytsave doctor                                # Check environment and tool paths
```

To update `ytsave` itself: `npm install -g ytsave@latest`

---

## Troubleshooting

### 1. `Sign in to confirm you’re not a bot`

YouTube may temporarily request session verification when using a VPN / Cloudflare WARP, on shared networks, or after repeated heavy downloads from the same IP:

- **Turn off VPN or Cloudflare WARP:** In most cases, downloads work immediately with no extra flags once VPN/WARP is disabled.
- **Use your signed-in browser session:**
  ```bash
  ytsave "https://youtu.be/YE7VzlLtp-4" -q 1080p --cookies-from-browser chrome
  ```
  *(Supported browsers: `chrome`, `safari`, `firefox`, `brave`, `edge`. You can also set `export YTSAVE_COOKIES_FROM_BROWSER=chrome` so you don't have to pass the flag each time.)*

### 2. Browser cookie access on macOS & Windows

If `--cookies-from-browser` reports an OS permission or database error:

- **macOS (`could not find ... cookies database`):** macOS privacy protection blocks terminals from reading browser data by default. Enable your terminal app in **System Settings → Privacy & Security → Full Disk Access**, then restart the terminal.
- **Windows (`Permission denied` / `Failed to decrypt with DPAPI`):** Chrome and Edge on Windows lock their cookie database while open and use App-Bound Encryption. Use `--cookies-from-browser firefox` instead, or close Chrome/Edge completely before running the command.
- **Alternative (works anywhere without OS permissions):** Export a Netscape `cookies.txt` file from your browser and pass `--cookies cookies.txt`.

---

## Node.js & TypeScript API

Use `ytsave` inside your own JavaScript or TypeScript project (TypeScript types included):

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
