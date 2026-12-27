#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBinDir, getPackageVersion } from "../src/binaries.js";
import { manageCleanup } from "../src/cleanup.js";
import {
  attachDownloadKeyControls,
  formatDuration,
  ProgressReporter,
  runInteractiveWizard,
  style,
} from "../src/cli-ui.js";
import {
  download,
  downloadPlaylist,
  downloadVideo,
  ensureBinaries,
  getBinaryStatus,
  getVideoInfo,
  PauseController,
  SUPPORTED_FORMATS,
  updateBinaries,
} from "../src/index.js";

export function printHelp(version = getPackageVersion()) {
  const cancelKey = process.platform === "darwin" ? "Control+C" : "Ctrl+C";
  console.log(`${style.bold("ytsave")} v${version}
Zero-setup YouTube video and playlist downloader for Node.js.

${style.bold("Usage:")}
  ytsave                                   Start the guided download
  ytsave <url> [options]                   Download a video or playlist
  ytsave info <url> [--json]               Inspect video or playlist metadata
  ytsave update                            Update managed yt-dlp and verify ffmpeg
  ytsave setup                             Install download tools in advance
  ytsave doctor                            Show binary paths and environment status

${style.bold("Download cache (scheduled cleanup is off by default):")}
  ytsave cleanup --enable                  Enable scheduled cleanup after 24h
  ytsave cleanup --disable                 Disable scheduling and remove any existing task
  ytsave cleanup --status                  Show the current cleanup setting
  ytsave cleanup --now                     Remove expired partial files and metadata now

${style.bold("Options:")}
  -f, --format <format>                    Output format: mp4, mp3, m4a, webm, mkv, wav, flac, opus (default: mp4)
  -q, --quality <quality>                  Quality, e.g. 1080p, 4k, 320k, worst (default: best)
  -o, --output <dir>                       Output directory (default: current directory)
      --playlist                           Download entire playlist if URL contains list=
      --no-playlist                        Download single video only
      --playlist-items <range>             Playlist items to download (e.g. 1-5 or 1,3,7)

${style.bold("Advanced options:")}
      --subtitles [langs]                  Download subtitles (default: en.*,tr.*)
      --embed-metadata                     Embed media metadata tags
      --embed-thumbnail                    Embed cover thumbnail into output file
      --cookies-from-browser <browser>     Read cookies from browser (chrome, firefox, safari, edge, brave)
      --cookies <file>                     Path to Netscape cookies.txt file
      --proxy <url>                        HTTP/SOCKS proxy URL
      --quiet                              Suppress progress output
      --verbose                            Show raw yt-dlp console output
  -v, --version                            Print ytsave version
  -h, --help                               Show this help message

${style.bold("Interactive controls:")}
  Space                                    Pause or resume the active download
  ${cancelKey.padEnd(40, " ")} Cancel download (resume within 24h with the same settings)

${style.bold("Examples:")}
  ytsave
  ytsave "https://youtu.be/dQw4w9WgXcQ" -q 1080p -o ./videos
  ytsave "https://www.youtube.com/playlist?list=PL123456789" -f mp3 -o ./music
  ytsave info https://www.youtube.com/watch?v=dQw4w9WgXcQ`);
}

/**
 * Parse CLI arguments cleanly with support for subcommands, short flags, and `--flag=value`.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const result = {
    command: "download",
    url: undefined,
    format: "mp4",
    quality: "best",
    output: undefined,
    playlist: undefined,
    playlistItems: undefined,
    subtitles: undefined,
    embedMetadata: false,
    embedThumbnail: false,
    cookiesFromBrowser: undefined,
    cookiesFile: undefined,
    proxy: undefined,
    json: false,
    quiet: false,
    verbose: false,
    help: false,
    version: false,
  };

  const rawArgs = argv.slice(2);
  if (rawArgs.length === 0) {
    result.command = "wizard";
    return result;
  }

  if (rawArgs[0] === "cleanup") {
    result.command = "cleanup";
    if (rawArgs.length === 2 && ["-h", "--help"].includes(rawArgs[1])) {
      result.help = true;
      return result;
    }
    if (rawArgs.length > 2 || (rawArgs.length === 2 &&
        !["--enable", "--disable", "--status", "--now"].includes(rawArgs[1]))) {
      throw new Error("Usage: ytsave cleanup [--enable | --disable | --status | --now]");
    }
    result.cleanupAction = rawArgs[1]?.slice(2) ?? "status";
    return result;
  }

  // Expand `--key=value` tokens into `["--key", "value"]`
  const tokens = [];
  for (const token of rawArgs) {
    if (token.startsWith("--") && token.includes("=")) {
      const eq = token.indexOf("=");
      tokens.push(token.slice(0, eq), token.slice(eq + 1));
    } else {
      tokens.push(token);
    }
  }

  const subcommands = new Set(["download", "wizard", "info", "update", "doctor", "setup"]);
  let index = 0;
  if (subcommands.has(tokens[0])) {
    result.command = tokens[0];
    index = 1;
  }

  const takeValue = (flagName) => {
    const val = tokens[index + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`${flagName} requires a value`);
    }
    index++;
    return val;
  };

  for (; index < tokens.length; index++) {
    const arg = tokens[index];

    if (arg === "--") {
      if (!result.url && tokens[index + 1]) {
        result.url = tokens[index + 1];
      }
      break;
    }

    switch (arg) {
      case "-h":
      case "--help":
        result.help = true;
        break;
      case "-v":
      case "--version":
        result.version = true;
        break;
      case "-f":
      case "--format": {
        const fmt = takeValue(arg).toLowerCase();
        if (!SUPPORTED_FORMATS.includes(fmt)) {
          throw new Error(
            `Unsupported --format "${fmt}". Choose one of: ${SUPPORTED_FORMATS.join(", ")}`
          );
        }
        result.format = fmt;
        break;
      }
      case "-q":
      case "--quality":
        result.quality = takeValue(arg).toLowerCase();
        break;
      case "-o":
      case "--output":
        result.output = takeValue(arg);
        break;
      case "--playlist":
        result.playlist = true;
        break;
      case "--no-playlist":
        result.playlist = false;
        break;
      case "--playlist-items":
        result.playlistItems = takeValue(arg);
        break;
      case "--subtitles": {
        const next = tokens[index + 1];
        if (next && !next.startsWith("-")) {
          result.subtitles = next;
          index++;
        } else {
          result.subtitles = true;
        }
        break;
      }
      case "--embed-metadata":
        result.embedMetadata = true;
        break;
      case "--embed-thumbnail":
        result.embedThumbnail = true;
        break;
      case "--cookies-from-browser":
        result.cookiesFromBrowser = takeValue(arg);
        break;
      case "--cookies":
        result.cookiesFile = takeValue(arg);
        break;
      case "--proxy":
        result.proxy = takeValue(arg);
        break;
      case "--json":
        result.json = true;
        break;
      case "--quiet":
        result.quiet = true;
        break;
      case "--verbose":
        result.verbose = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option "${arg}". Run "ytsave --help" for usage.`);
        }
        if (!result.url) {
          result.url = arg;
        }
        break;
    }
  }

  return result;
}

async function handleDoctor() {
  const status = await getBinaryStatus();
  console.log(`${style.bold("ytsave environment diagnostics")}`);
  console.log(style.dim("----------------------------------------"));
  console.log(`Platform       : ${status.platform}-${status.arch}${status.musl ? " (musl)" : ""}`);
  console.log(`Node.js        : ${status.nodeVersion} (${status.nodePath})`);
  console.log(`Binary cache   : ${status.binDir}`);
  console.log(
    `yt-dlp         : ${
      status.ytDlp.installed
        ? `${style.green("ready")} (${status.ytDlp.version}, ${status.ytDlp.source}) -> ${status.ytDlp.path}`
        : `${style.yellow("not yet downloaded")} (installed when needed)`
    }`
  );
  console.log(
    `ffmpeg         : ${
      status.ffmpeg.installed
        ? `${style.green("ready")} (${status.ffmpeg.source}) -> ${status.ffmpeg.path}`
        : `${style.yellow("not yet downloaded")} (installed when needed)`
    }`
  );
  console.log(
    `ffprobe        : ${
      status.ffmpeg.ffprobePath
        ? `${style.green("ready")} -> ${status.ffmpeg.ffprobePath}`
        : `${style.yellow("not yet downloaded")}`
    }`
  );
}

async function handleUpdate(opts) {
  const reporter = new ProgressReporter({ quiet: opts.quiet });
  try {
    const res = await updateBinaries({
      onSetupProgress: (evt) => reporter.onSetupProgress(evt),
    });
    reporter.done();
    if (!opts.quiet) {
      if (res.upToDate) {
        console.log(`${style.green("Up to date:")} yt-dlp ${res.ytDlpVersion} (${res.ytDlpPath})`);
      } else {
        console.log(`${style.green("Updated:")} yt-dlp ${res.ytDlpVersion} (${res.ytDlpPath})`);
      }
      console.log(`${style.green("Verified:")} ffmpeg (${res.ffmpegSource}) -> ${res.ffmpegPath}`);
    }
  } finally {
    reporter.done();
  }
}

async function handleSetup(opts) {
  const reporter = new ProgressReporter({ quiet: opts.quiet });
  try {
    const res = await ensureBinaries({
      onSetupProgress: (evt) => reporter.onSetupProgress(evt),
    });
    reporter.done();
    if (!opts.quiet) {
      console.log(`${style.green("Ready:")} yt-dlp (${res.ytDlpSource}) -> ${res.ytDlpPath}`);
      console.log(`${style.green("Ready:")} ffmpeg (${res.ffmpegSource}) -> ${res.ffmpegPath}`);
    }
  } finally {
    reporter.done();
  }
}

async function handleInfo(opts) {
  if (!opts.url) {
    throw new Error('Missing URL. Usage: ytsave info "<url>"');
  }
  const reporter = new ProgressReporter({ quiet: opts.quiet || opts.json });
  try {
    const info = await getVideoInfo(opts.url, {
      playlist: opts.playlist,
      cookiesFromBrowser: opts.cookiesFromBrowser,
      cookiesFile: opts.cookiesFile,
      proxy: opts.proxy,
      onSetupProgress: (evt) => reporter.onSetupProgress(evt),
    });
    reporter.done();

    if (opts.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }

    if (info.type === "playlist") {
      console.log(`${style.bold(info.title || "Playlist")}`);
      console.log(style.dim("----------------------------------------"));
      if (info.uploader) console.log(`Channel   : ${info.uploader}`);
      console.log(`Items     : ${info.entryCount}`);
      console.log(`URL       : ${info.webpageUrl}`);
      if (info.entries.length > 0) {
        console.log("");
        const preview = info.entries.slice(0, 15);
        for (const item of preview) {
          const dur = item.duration ? ` (${formatDuration(item.duration)})` : "";
          console.log(
            `  ${String(item.index).padStart(2, " ")}. ${item.title || item.id}${style.dim(dur)}`
          );
        }
        if (info.entries.length > preview.length) {
          console.log(style.dim(`  ... and ${info.entries.length - preview.length} more items`));
        }
      }
      return;
    }

    console.log(`${style.bold(info.title || "Video")}`);
    console.log(style.dim("----------------------------------------"));
    if (info.uploader) console.log(`Channel     : ${info.uploader}`);
    if (info.duration !== null) console.log(`Duration    : ${formatDuration(info.duration)}`);
    if (info.viewCount !== null) console.log(`Views       : ${info.viewCount.toLocaleString("en-US")}`);
    if (info.availableResolutions.length > 0) {
      console.log(`Resolutions : ${info.availableResolutions.join(", ")}`);
    }
    console.log(`URL         : ${info.webpageUrl}`);
  } finally {
    reporter.done();
  }
}

async function handleDownload(opts) {
  const abortController = new AbortController();
  const pauseController = new PauseController();
  const interactiveTty = Boolean(
    !opts.quiet &&
      !opts.verbose &&
      process.stdin.isTTY &&
      process.stderr.isTTY &&
      typeof process.stdin.setRawMode === "function"
  );

  let cancelRequested = false;
  const requestCancel = () => {
    if (cancelRequested) {
      process.exit(130);
    }
    cancelRequested = true;
    keyControls.detach();
    reporter.done();
    abortController.abort();
  };

  const keyControls = attachDownloadKeyControls({
    pauseController,
    onCancel: requestCancel,
    enabled: interactiveTty,
  });

  const reporter = new ProgressReporter({
    quiet: opts.quiet || opts.verbose,
    showCancelHint: true,
    showPauseHint: keyControls.attached,
  });

  const offPause = pauseController.onChange((paused) => reporter.setPaused(paused));

  // The downloader runs in its own process group. Forward terminal hangup
  // through the same cleanup path as Ctrl+C so it can flush resume state.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  if (process.platform === "win32") signals.push("SIGBREAK");
  for (const sig of signals) {
    process.on(sig, requestCancel);
  }

  try {
    const commonOptions = {
      format: opts.format,
      quality: opts.quality,
      output: opts.output,
      playlist: opts.playlist,
      playlistItems: opts.playlistItems,
      subtitles: opts.subtitles,
      embedMetadata: opts.embedMetadata,
      embedThumbnail: opts.embedThumbnail,
      cookiesFromBrowser: opts.cookiesFromBrowser,
      cookiesFile: opts.cookiesFile,
      proxy: opts.proxy,
      verbose: opts.verbose,
      quiet: opts.quiet,
      signal: abortController.signal,
      pauseController,
      onSetupProgress: (evt) => {
        if (!cancelRequested) reporter.onSetupProgress(evt);
      },
      onProgress: (evt) => {
        if (!cancelRequested) reporter.onDownloadProgress(evt);
      },
    };

    let res;
    if (opts.playlist === true) {
      res = await downloadPlaylist(opts.url, commonOptions);
    } else if (opts.playlist === false) {
      res = await downloadVideo(opts.url, commonOptions);
    } else {
      res = await download(opts.url, commonOptions);
    }

    reporter.done();

    if (!opts.quiet) {
      if (res.files.length > 1) {
        console.log(
          `${style.green("Completed:")} Downloaded ${res.files.length} files to ${style.bold(res.outputDir)}`
        );
      } else if (res.filePath) {
        console.log(`${style.green("Saved:")} ${res.filePath}`);
      } else {
        console.log(`${style.green("Completed:")} Saved to ${res.outputDir}`);
      }
      if (res.files.some((file) => file.ext === "mp4" && /^(vp0?9|av0?1)/i.test(file.videoCodec))) {
        console.error(style.yellow(
          "This MP4 uses VP9 or AV1. If your player shows no picture, open it in VLC."
        ));
      }
    }
  } finally {
    keyControls.detach();
    offPause();
    for (const sig of signals) {
      process.removeListener(sig, requestCancel);
    }
    reporter.done();
  }
}

export async function runCli(argv = process.argv) {
  const version = getPackageVersion();
  const opts = parseCliArgs(argv);

  if (opts.version) {
    console.log(version);
    return 0;
  }

  if (opts.help) {
    printHelp(version);
    return 0;
  }

  if (opts.command === "cleanup") {
    console.log(await manageCleanup(path.join(getBinDir(), "downloads"), opts.cleanupAction));
    return 0;
  }

  if (opts.command === "doctor") {
    await handleDoctor();
    return 0;
  }

  if (opts.command === "update") {
    await handleUpdate(opts);
    return 0;
  }

  if (opts.command === "setup") {
    await handleSetup(opts);
    return 0;
  }

  if (opts.command === "info") {
    await handleInfo(opts);
    return 0;
  }

  if (opts.command === "wizard" || (opts.command === "download" && !opts.url)) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      printHelp(version);
      return 1;
    }
    const wizardAnswers = await runInteractiveWizard(version);
    await handleDownload({
      ...opts,
      ...wizardAnswers,
      command: "download",
    });
    return 0;
  }

  await handleDownload(opts);
  return 0;
}

function isExecutedAsCli() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === path.resolve(selfPath)) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isExecutedAsCli()) {
  runCli(process.argv).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err) => {
      if (err?.name === "AbortError") {
        console.error(style.yellow("Cancelled."));
        process.exit(130);
      }
      console.error(`${style.red("Error:")} ${err?.message || err}`);
      process.exit(1);
    }
  );
}
