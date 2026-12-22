# Project Guidelines for ytsave

`ytsave` is a zero-setup Node.js tool (ESM, zero runtime npm dependencies) providing:
1. An interactive and scriptable **CLI tool** (`ytsave`) for downloading YouTube videos and playlists.
2. A typed **programmatic library API** (`import { downloadVideo, downloadPlaylist, download, getVideoInfo, PauseController } from "ytsave"`).

## Architecture
- `bin/ytsave.js` -> CLI entry point, argument parser, keyboard pause/cancel controls, subcommands (`info`, `update`, `doctor`, `setup`, `wizard`).
- `src/direct-download.js` -> Pure Node.js direct MP4/M4A stream downloader with HTTP Range resume and pause/resume support.
- `src/downloader.js` -> `yt-dlp` execution engine (`--js-runtimes node`, `--ffmpeg-location`, resumable cache temp directories, structured progress & output capture, self-healing updates).
- `src/process.js` -> `PauseController` and cross-platform subprocess suspension/termination (POSIX process groups + Windows `taskkill` tree cleanup).
- `src/binaries.js` -> Automatic cross-platform binary provisioning (`yt-dlp` standalone + `ffmpeg`/`ffprobe` static builds) with SHA-256 verification.
- `src/cli-ui.js` -> Clean terminal progress renderer, Space/Ctrl+C hints, and interactive wizard (`NO_COLOR`/TTY aware).
- `src/url.js` -> URL validation, normalization, and playlist vs single-video disambiguation.
- `src/index.js` & `src/index.d.ts` -> Public library exports and TypeScript definitions.
- `test/*.test.js` -> Cross-platform `node:test` test suite (macOS, Windows, Linux).
