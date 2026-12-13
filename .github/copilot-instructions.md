# Project Guidelines for ytsave

`ytsave` is a zero-setup Node.js tool (ESM, zero runtime npm dependencies) providing:
1. An interactive and scriptable **CLI tool** (`ytsave`) for downloading YouTube videos and playlists.
2. A typed **programmatic library API** (`import { downloadVideo, downloadPlaylist, download, getVideoInfo } from "ytsave"`).

## Architecture
- `bin/ytsave.js` -> CLI entry point, argument parser, subcommands (`info`, `update`, `doctor`, `setup`, `wizard`).
- `src/binaries.js` -> Automatic cross-platform binary provisioning (`yt-dlp` standalone + `ffmpeg`/`ffprobe` static builds) with SHA-256 verification.
- `src/downloader.js` -> `yt-dlp` execution engine (`--js-runtimes node`, `--ffmpeg-location`, structured progress & output capture, self-healing updates).
- `src/cli-ui.js` -> Clean terminal progress renderer and interactive wizard (no emojis, `NO_COLOR`/TTY aware).
- `src/url.js` -> URL validation, normalization, and playlist vs single-video disambiguation.
- `src/index.js` & `src/index.d.ts` -> Public library exports and TypeScript definitions.
- `test/*.test.js` -> `node:test` test suite.
