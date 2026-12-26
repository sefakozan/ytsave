import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ensureBinaries, getBinDir, updateBinaries } from "./binaries.js";
import {
  canDownloadDirectly,
  DirectDownloadUnavailable,
  downloadDirect,
  hasDirectPartial,
} from "./direct-download.js";
import {
  createAbortError,
  resolveSpawnCommand,
  resumePosixProcess,
  supportsPosixSuspend,
  suspendPosixProcess,
  terminateChildProcess,
} from "./process.js";
import { parseMediaUrl } from "./url.js";

export const VIDEO_FORMATS = Object.freeze(["mp4", "webm", "mkv"]);
export const AUDIO_FORMATS = Object.freeze(["mp3", "m4a", "wav", "flac", "opus"]);
export const SUPPORTED_FORMATS = Object.freeze([...VIDEO_FORMATS, ...AUDIO_FORMATS]);

export const QUALITY_HEIGHT_MAP = Object.freeze({
  "4k": 2160,
  "2160p": 2160,
  "2k": 1440,
  "1440p": 1440,
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
  "360p": 360,
  "240p": 240,
});

const EXPLICIT_AUDIO_BITRATES = new Set(["320k", "256k", "192k", "128k"]);

export const SUPPORTED_QUALITIES = Object.freeze([
  "best",
  "2160p",
  "4k",
  "1440p",
  "2k",
  "1080p",
  "720p",
  "480p",
  "360p",
  "240p",
  "320k",
  "256k",
  "192k",
  "128k",
  "worst",
]);

const PROGRESS_PREFIX = "__YTSAVE_PROGRESS__";
const POSTPROCESS_PREFIX = "__YTSAVE_POSTPROCESS__";
const FILE_PREFIX = "__YTSAVE_FILE__";
const DONE_PREFIX = "__YTSAVE_DONE__";

/**
 * Validate and normalize requested media format.
 * @param {string} [format]
 * @returns {string}
 */
export function normalizeFormat(format = "mp4") {
  const normalized = String(format || "mp4").trim().toLowerCase();
  if (!SUPPORTED_FORMATS.includes(normalized)) {
    throw new Error(
      `Unsupported format "${format}". Supported formats: ${SUPPORTED_FORMATS.join(", ")}`
    );
  }
  return normalized;
}

/**
 * Validate and normalize requested media quality.
 * @param {string} [quality]
 * @returns {string}
 */
export function normalizeQuality(quality = "best") {
  const normalized = String(quality || "best").trim().toLowerCase();
  if (!SUPPORTED_QUALITIES.includes(normalized)) {
    throw new Error(
      `Unsupported quality "${quality}". Supported qualities: ${SUPPORTED_QUALITIES.join(", ")}`
    );
  }
  return normalized;
}

/**
 * Build the `yt-dlp` format selector and post-processing flags for the target format & quality.
 * @param {string} format
 * @param {string} quality
 * @returns {string[]}
 */
export function buildFormatArgs(format, quality = "best") {
  const fmt = normalizeFormat(format);
  const qual = normalizeQuality(quality);

  if (AUDIO_FORMATS.includes(fmt)) {
    const audioQuality =
      qual === "worst"
        ? "9"
        : EXPLICIT_AUDIO_BITRATES.has(qual)
          ? qual.toUpperCase()
          : "0";
    return ["-f", "bestaudio/best", "-x", "--audio-format", fmt, "--audio-quality", audioQuality];
  }

  const maxHeight = QUALITY_HEIGHT_MAP[qual] || null;
  const heightFilter = maxHeight ? `[height<=${maxHeight}]` : "";

  if (fmt === "mp4") {
    // MP4 can contain VP9 or AV1. Prefer AVC at equal resolution, even
    // when yt-dlp would otherwise rank a higher frame rate first.
    if (qual === "worst") {
      return [
        "-f",
        "worstvideo[ext=mp4][vcodec^=avc]+worstaudio[ext=m4a]/worstvideo[ext=mp4]+worstaudio[ext=m4a]/worst[ext=mp4]/worst",
        "--merge-output-format",
        "mp4",
      ];
    }
    const video = `bestvideo${heightFilter}`;
    const combined = `best${heightFilter}`;
    const selectors = [
      `${video}+bestaudio`,
      `${combined}[ext=mp4]`,
      combined,
    ];
    if (maxHeight) selectors.push("best");
    return [
      "-f", selectors.join("/"),
      "--format-sort-force",
      "--format-sort", "res,vcodec:h264,lang,acodec:aac",
      "--merge-output-format", "mp4",
    ];
  }

  if (qual === "worst") {
    return ["-f", "worstvideo+worstaudio/worst", "--merge-output-format", fmt];
  }

  // webm / mkv
  return [
    "-f",
    `bestvideo${heightFilter}+bestaudio/best${heightFilter}/best`,
    "--merge-output-format",
    fmt,
  ];
}

/**
 * Parse a structured progress line emitted by yt-dlp `--progress-template`.
 * @param {string} line
 */
export function parseProgressLine(line) {
  const idx = line.indexOf(PROGRESS_PREFIX);
  if (idx !== -1) {
    const payload = line.slice(idx + PROGRESS_PREFIX.length);
    const [
      percentRaw = "",
      downloadedRaw = "",
      totalRaw = "",
      estimateRaw = "",
      speedRaw = "",
      etaRaw = "",
      titleRaw = "",
      playlistIndexRaw = "",
      playlistCountRaw = "",
    ] = payload.split("|");

    const parseNum = (val) => {
      if (!val || val === "NA" || val === "None") return null;
      const num = Number.parseFloat(val);
      return Number.isFinite(num) ? num : null;
    };

    const cleanPercentStr = percentRaw.replace("%", "").trim();
    const percentFromStr = parseNum(cleanPercentStr);
    const downloadedBytes = parseNum(downloadedRaw);
    const totalBytes = parseNum(totalRaw) ?? parseNum(estimateRaw);
    const computedPercent =
      percentFromStr ??
      (downloadedBytes !== null && totalBytes && totalBytes > 0
        ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10)
        : null);

    return {
      phase: "downloading",
      percent: computedPercent !== null ? Math.min(100, Math.max(0, computedPercent)) : null,
      downloadedBytes,
      totalBytes,
      speedBytesPerSec: parseNum(speedRaw),
      etaSeconds: parseNum(etaRaw),
      title: titleRaw && titleRaw !== "NA" ? titleRaw.trim() : null,
      playlistIndex: parseNum(playlistIndexRaw),
      playlistCount: parseNum(playlistCountRaw),
    };
  }

  const ppIdx = line.indexOf(POSTPROCESS_PREFIX);
  if (ppIdx !== -1) {
    const payload = line.slice(ppIdx + POSTPROCESS_PREFIX.length);
    const [status = "", postprocessor = "", titleRaw = ""] = payload.split("|");
    return {
      phase: "processing",
      status: status && status !== "NA" ? status.trim() : "started",
      postprocessor: postprocessor && postprocessor !== "NA" ? postprocessor.trim() : null,
      percent: 100,
      downloadedBytes: null,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      title: titleRaw && titleRaw !== "NA" ? titleRaw.trim() : null,
      playlistIndex: null,
      playlistCount: null,
    };
  }

  return null;
}

/**
 * Parse a structured output file line emitted by yt-dlp `--print`.
 * @param {string} line
 */
export function parsePrintedFileLine(line) {
  let prefix = null;
  if (line.startsWith(FILE_PREFIX)) prefix = FILE_PREFIX;
  else if (line.startsWith(DONE_PREFIX)) prefix = DONE_PREFIX;
  if (!prefix) return null;

  const [filePath = "", id = "", title = "", durationRaw = "", ext = "", videoCodec = ""] = line
    .slice(prefix.length)
    .split("\t");

  if (!filePath || filePath === "NA") return null;
  const dur = Number.parseFloat(durationRaw);
  return {
    filePath: filePath.trim(),
    id: id && id !== "NA" ? id.trim() : null,
    title: title && title !== "NA" ? title.trim() : null,
    duration: Number.isFinite(dur) ? dur : null,
    ext: ext && ext !== "NA" ? ext.trim() : null,
    ...(videoCodec && videoCodec !== "none" && videoCodec !== "NA" ? { videoCodec } : {}),
  };
}

/**
 * Compute safe `--trim-filenames` length so temporary `.part` and fragment paths
 * never exceed Windows `MAX_PATH` (260 characters).
 * @param {string} outputDir
 * @param {string | undefined} tempDir
 * @returns {string}
 */
function resolveFilenameTrimLimit(outputDir, tempDir) {
  if (process.platform !== "win32") return "200";
  const longestBase = Math.max(outputDir ? outputDir.length : 0, tempDir ? tempDir.length : 0);
  return String(Math.max(48, Math.min(200, 220 - longestBase)));
}

/**
 * Build complete `yt-dlp` command-line arguments for a download request.
 *
 * @param {string} normalizedUrl
 * @param {{
 *   playlist: boolean,
 *   format: string,
 *   quality: string,
 *   outputDir: string,
 *   tempDir?: string,
 *   filenameTemplate?: string,
 *   subtitles?: boolean | string,
 *   embedMetadata?: boolean,
 *   embedThumbnail?: boolean,
 *   cookiesFromBrowser?: string,
 *   cookiesFile?: string,
 *   proxy?: string,
 *   playlistStart?: number,
 *   playlistEnd?: number,
 *   playlistItems?: string,
 *   extraArgs?: string[],
 *   rawOutput?: boolean,
 *   binaries: {nodePath: string, ffmpegLocation: string | null}
 * }} config
 * @returns {string[]}
 */
export function buildYtDlpArgs(normalizedUrl, config) {
  const args = [
    "--ignore-config",
    "--no-simulate",
    "--continue",
    "--part",
    "--newline",
    "--trim-filenames",
    resolveFilenameTrimLimit(config.outputDir, config.tempDir),
    "--js-runtimes",
    `node:${config.binaries.nodePath}`,
  ];

  if (config.binaries.ffmpegLocation) {
    args.push("--ffmpeg-location", config.binaries.ffmpegLocation);
  }

  if (process.platform === "win32") {
    args.push("--windows-filenames");
  }

  if (config.playlist) {
    args.push("--yes-playlist", "--ignore-errors");
  } else {
    args.push("--no-playlist");
  }

  const defaultTemplate = config.playlist
    ? "%(playlist_title,playlist|Playlist)s/%(playlist_index)s - %(title)s.%(ext)s"
    : "%(title)s.%(ext)s";

  args.push("-P", config.outputDir, "-o", config.filenameTemplate || defaultTemplate);
  if (config.tempDir) args.push("-P", `temp:${config.tempDir}`);
  args.push(...buildFormatArgs(config.format, config.quality));

  if (config.subtitles) {
    const langs = typeof config.subtitles === "string" ? config.subtitles : "en.*,tr.*";
    args.push("--write-subs", "--write-auto-subs", "--sub-langs", langs);
  }

  if (config.embedMetadata) {
    args.push("--embed-metadata");
  }

  if (config.embedThumbnail) {
    args.push("--embed-thumbnail");
  }

  const cookiesFromBrowser =
    config.cookiesFromBrowser || process.env.YTSAVE_COOKIES_FROM_BROWSER;
  if (cookiesFromBrowser) {
    args.push("--cookies-from-browser", cookiesFromBrowser);
  }

  if (config.cookiesFile) {
    args.push("--cookies", path.resolve(process.cwd(), config.cookiesFile));
  }

  if (config.proxy) {
    args.push("--proxy", config.proxy);
  }

  if (Number.isInteger(config.playlistStart) && config.playlistStart > 0) {
    args.push("--playlist-start", String(config.playlistStart));
  }

  if (Number.isInteger(config.playlistEnd) && config.playlistEnd > 0) {
    args.push("--playlist-end", String(config.playlistEnd));
  }

  if (config.playlistItems) {
    args.push("--playlist-items", String(config.playlistItems));
  }

  if (!config.rawOutput) {
    args.push(
      "--progress",
      "--no-warnings",
      "--progress-template",
      `download:${PROGRESS_PREFIX}%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.title)s|%(info.playlist_index)s|%(info.n_entries)s`,
      "--progress-template",
      `postprocess:${POSTPROCESS_PREFIX}%(progress.status)s|%(progress.postprocessor)s|%(info.title)s`,
      "--print",
      `after_move:${FILE_PREFIX}%(filepath,_filename|)s\t%(id|)s\t%(title|)s\t%(duration|)s\t%(ext|)s\t%(vcodec|)s`,
      "--print",
      `after_video:${DONE_PREFIX}%(filepath,_filename|)s\t%(id|)s\t%(title|)s\t%(duration|)s\t%(ext|)s\t%(vcodec|)s`
    );
  }

  if (Array.isArray(config.extraArgs) && config.extraArgs.length > 0) {
    args.push(...config.extraArgs);
  }

  args.push("--", normalizedUrl);
  return args;
}

/**
 * Clean up verbose `yt-dlp` error output and append a concise, actionable `ytsave` hint
 * for YouTube bot verification and OS-specific browser cookie access restrictions.
 * @param {string} rawMessage
 * @param {string} [targetUrl]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function formatYtDlpError(rawMessage, targetUrl, platform = process.platform) {
  if (!rawMessage) return "";

  if (/sign in to confirm you['’]re not a bot/i.test(rawMessage)) {
    const recommendedBrowser = platform === "win32" ? "firefox" : "chrome";
    const browsers =
      platform === "darwin"
        ? "chrome, safari, firefox, brave, edge"
        : "firefox, chrome, edge, brave";
    const sampleUrl = targetUrl || "<url>";
    return [
      "YouTube requested sign-in verification (\"Sign in to confirm you're not a bot\").",
      "- If VPN or Cloudflare WARP is enabled, turning it off usually fixes this immediately.",
      `- Or use your browser session: ytsave "${sampleUrl}" --cookies-from-browser ${recommendedBrowser}`,
      `  (Supported browsers: ${browsers} — or pass --cookies cookies.txt)`,
    ].join("\n");
  }

  if (
    platform === "darwin" &&
    /could not find .* cookies database|operation not permitted/i.test(rawMessage)
  ) {
    return [
      rawMessage,
      "macOS blocked terminal access to browser cookies.",
      "- Enable your terminal app in System Settings -> Privacy & Security -> Full Disk Access, then restart the terminal.",
      "- Or export a cookies file from your browser and pass: --cookies cookies.txt",
    ].join("\n");
  }

  if (
    platform === "win32" &&
    /failed to decrypt with dpapi|could not copy .* cookie database|permission denied.*cookies|could not find .* cookies database/i.test(
      rawMessage
    )
  ) {
    return [
      rawMessage,
      "Windows restricted access to Chromium browser cookies (file lock / App-Bound Encryption).",
      "- Use Firefox instead (--cookies-from-browser firefox), close Chrome/Edge completely before running, or pass: --cookies cookies.txt",
    ].join("\n");
  }

  return rawMessage;
}

/**
 * Determine whether an error message looks like a stale YouTube extractor issue
 * where auto-updating `yt-dlp` could heal the download.
 * @param {string} message
 */
function isPotentialOutdatedExtractorError(message) {
  const lower = message.toLowerCase();
  return (
    lower.includes("signature extraction failed") ||
    lower.includes("nsig extraction failed") ||
    lower.includes("unable to extract") ||
    lower.includes("requested format is not available") ||
    lower.includes("http error 403")
  );
}

/**
 * Resolve a deterministic temporary cache directory for partial downloads so cancelled or
 * interrupted downloads resume seamlessly when re-run with the same format.
 *
 * @param {string} outputDir
 * @param {import("./url.js").parseMediaUrl extends (u: string) => infer R ? R : any} parsedUrl
 * @param {boolean} isPlaylist
 * @param {string} format
 * @param {string} quality
 * @param {Record<string, any>} options
 * @returns {string}
 */
export function resolveDownloadTempDir(outputDir, parsedUrl, isPlaylist, format, quality, options = {}) {
  const downloadsRoot = path.join(getBinDir(options.binDir), "downloads");

  // Preserve seamless resume for pre-existing 64-char SHA-256 partial folders already on disk.
  const legacyKey = createHash("sha256")
    .update(
      JSON.stringify([
        outputDir,
        parsedUrl.url,
        isPlaylist,
        format,
        quality,
        options.filenameTemplate,
        options.extraArgs,
      ])
    )
    .digest("hex");
  const legacyDir = path.join(downloadsRoot, legacyKey);
  if (fs.existsSync(legacyDir)) {
    return legacyDir;
  }

  const normalizedDir = process.platform === "win32" ? outputDir.toLowerCase() : outputDir;
  const mediaIdentity =
    parsedUrl.isYouTube && !isPlaylist && parsedUrl.videoId
      ? `yt:video:${parsedUrl.videoId}`
      : parsedUrl.isYouTube && isPlaylist && parsedUrl.playlistId
        ? `yt:playlist:${parsedUrl.playlistId}`
        : parsedUrl.url;

  const key = createHash("sha256")
    .update(
      JSON.stringify([
        normalizedDir,
        mediaIdentity,
        isPlaylist,
        format,
        quality,
        options.filenameTemplate || "",
        options.extraArgs || [],
      ])
    )
    .digest("hex")
    .slice(0, 24);

  return path.join(downloadsRoot, key);
}

const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_CACHE_NAME = /^(?:[a-f0-9]{24}|[a-f0-9]{64})$/;

// Appending to a .part file does not update its parent directory's mtime.
// Check nested playlist entries too, without following symbolic links.
async function cacheIsExpired(dir, cutoff) {
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.mtimeMs > cutoff) return false;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!(await cacheIsExpired(file, cutoff))) return false;
    } else if ((await fsp.lstat(file)).mtimeMs > cutoff) {
      return false;
    }
  }
  return true;
}

async function pruneDownloadCache(tempDir) {
  const root = path.dirname(tempDir);
  const cutoff = Date.now() - RESUME_WINDOW_MS;
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    if (!DOWNLOAD_CACHE_NAME.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (!entry.isDirectory()) {
      if (dir === tempDir) throw new Error("Invalid download cache directory");
      continue;
    }
    try {
      if (await cacheIsExpired(dir, cutoff)) {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    } catch (err) {
      // A busy unrelated cache should not block the requested download.
      // Never append to expired data if cleanup of this download failed.
      if (dir === tempDir && err.code !== "ENOENT") throw err;
    }
  }
}

async function touchDownloadCache(dir) {
  const now = new Date();
  await fsp.utimes(dir, now, now).catch(() => {});
}

/**
 * Check whether `tempDir` already contains `yt-dlp` partial files (excluding direct-download state).
 * @param {string} tempDir
 * @returns {Promise<boolean>}
 */
async function hasYtDlpPartials(tempDir) {
  try {
    const entries = await fsp.readdir(tempDir);
    return entries.some(
      (name) => name !== "direct.part" && name !== "direct.json" && !name.startsWith(".")
    );
  } catch {
    return false;
  }
}

/**
 * Spawn `yt-dlp` and parse structured progress & output metadata with full pause/resume
 * and clean cross-platform cancellation support.
 *
 * - On macOS & Linux: suspends and resumes the `yt-dlp` process group in place via `SIGSTOP`/`SIGCONT`.
 * - On Windows (or when `suspendStrategy === "respawn"`): cleanly stops the process tree on pause
 *   (releasing `.part` file locks) and respawns `yt-dlp` with `--continue` on resume.
 */
export async function executeYtDlp(ytDlpPath, args, options = {}) {
  const rawOutput = Boolean(options.rawOutput);
  const pauseController = options.pauseController || null;
  const usePosixSuspend =
    supportsPosixSuspend() && options.suspendStrategy !== "respawn" && !rawOutput;

  /** @type {Map<string, {filePath: string, id: string | null, title: string | null, duration: number | null, ext: string | null, videoCodec?: string}>} */
  const filesMap = new Map();
  const errorLines = [];
  let aborted = Boolean(options.signal?.aborted);

  const pushErrorLine = (text) => {
    errorLines.push(text);
    if (errorLines.length > 25) errorLines.shift();
  };

  const handleLine = (rawLine, isStderr) => {
    const line = rawLine.trim();
    if (!line) return;

    const progress = parseProgressLine(line);
    if (progress) {
      options.onProgress?.(progress);
      return;
    }

    const fileEntry = parsePrintedFileLine(line);
    if (fileEntry) {
      const key = fileEntry.id || fileEntry.filePath;
      const prev = filesMap.get(key);
      filesMap.set(key, {
        filePath: fileEntry.filePath || prev?.filePath,
        id: fileEntry.id || prev?.id || null,
        title: fileEntry.title || prev?.title || null,
        duration: fileEntry.duration ?? prev?.duration ?? null,
        ext: fileEntry.ext || prev?.ext || null,
        videoCodec: fileEntry.videoCodec || prev?.videoCodec,
      });
      return;
    }

    if (isStderr || line.startsWith("ERROR:")) {
      pushErrorLine(line.replace(/^ERROR:\s*/i, ""));
    }
  };

  while (true) {
    if (aborted || options.signal?.aborted) {
      throw createAbortError();
    }

    if (pauseController?.paused) {
      await pauseController.waitIfPaused(options.signal);
    }

    if (aborted || options.signal?.aborted) {
      throw createAbortError();
    }

    const resolved = resolveSpawnCommand(ytDlpPath, args);
    const useGroup = process.platform !== "win32" && !rawOutput;

    const attemptResult = await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(resolved.file, resolved.args, {
          cwd: options.cwd || process.cwd(),
          shell: false,
          detached: useGroup,
          windowsHide: true,
          stdio: rawOutput ? "inherit" : ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        reject(new Error(`Failed to execute yt-dlp (${ytDlpPath}): ${err.message}`));
        return;
      }

      let isSuspended = false;
      let pausedStop = false;
      /** @type {Promise<void> | null} */
      let stopPromise = null;

      const onParentExit = () => {
        if (useGroup && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // ignore
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      };
      process.on("exit", onParentExit);

      const triggerStop = (forAbort) => {
        if (forAbort) aborted = true;
        if (!stopPromise) {
          const wasPaused = isSuspended;
          isSuspended = false;
          stopPromise = terminateChildProcess(child, {
            useGroup,
            wasPaused,
            gracefulSignal: "SIGINT",
          });
        }
      };

      const onAbort = () => {
        triggerStop(true);
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const offPause = pauseController
        ? pauseController.onChange((paused) => {
            if (aborted) return;
            if (paused) {
              if (usePosixSuspend) {
                isSuspended = true;
                suspendPosixProcess(child, useGroup);
              } else if (!pausedStop) {
                pausedStop = true;
                triggerStop(false);
              }
            } else if (usePosixSuspend && isSuspended) {
              isSuspended = false;
              resumePosixProcess(child, useGroup);
            }
          })
        : null;

      // Handle race where pause occurred right as child spawned
      if (pauseController?.paused && !aborted) {
        if (usePosixSuspend) {
          isSuspended = true;
          suspendPosixProcess(child, useGroup);
        } else {
          pausedStop = true;
          triggerStop(false);
        }
      }

      const cleanupListeners = () => {
        process.removeListener("exit", onParentExit);
        offPause?.();
        options.signal?.removeEventListener("abort", onAbort);
      };

      let stdoutBuf = "";
      let stderrBuf = "";
      if (!rawOutput) {
        child.stdout.on("data", (chunk) => {
          stdoutBuf += chunk.toString("utf8");
          const lines = stdoutBuf.split(/\r?\n|\r/);
          stdoutBuf = lines.pop() ?? "";
          for (const l of lines) handleLine(l, false);
        });

        child.stderr.on("data", (chunk) => {
          stderrBuf += chunk.toString("utf8");
          const lines = stderrBuf.split(/\r?\n|\r/);
          stderrBuf = lines.pop() ?? "";
          for (const l of lines) handleLine(l, true);
        });
      }

      child.on("error", (err) => {
        cleanupListeners();
        reject(new Error(`Failed to execute yt-dlp (${ytDlpPath}): ${err.message}`));
      });

      child.on("close", async (code, signal) => {
        if (!rawOutput) {
          if (stdoutBuf) handleLine(stdoutBuf, false);
          if (stderrBuf) handleLine(stderrBuf, true);
        }
        cleanupListeners();
        if (stopPromise) {
          await stopPromise.catch(() => {});
        }
        resolve({ code, signal, pausedStop });
      });
    });

    if (aborted || options.signal?.aborted) {
      throw createAbortError();
    }

    if (attemptResult.pausedStop) {
      continue;
    }

    const files = Array.from(filesMap.values());
    if (
      attemptResult.code === 0 ||
      (options.playlist && files.length > 0 && attemptResult.code === 1)
    ) {
      return { files };
    }

    const detail = formatYtDlpError(errorLines.slice(-4).join(" | "), options.targetUrl);
    throw new Error(
      detail ||
        `yt-dlp exited with code ${attemptResult.code}${
          attemptResult.signal ? ` (signal ${attemptResult.signal})` : ""
        }`
    );
  }
}

/**
 * Core download runner supporting single videos and playlists, automatic binary provisioning,
 * pause/resume, resumable partial downloads across cancellations, and self-healing updates.
 *
 * @param {string} url
 * @param {Record<string, any>} [options]
 * @param {{forceMode?: "video" | "playlist"}} [internal]
 */
async function runDownload(url, options = {}, internal = {}) {
  const parsedUrl = parseMediaUrl(url);
  const format = normalizeFormat(options.format || "mp4");
  const quality = normalizeQuality(options.quality || "best");
  const outputDir = path.resolve(process.cwd(), options.output || ".");

  const isPlaylist =
    internal.forceMode === "playlist"
      ? true
      : internal.forceMode === "video"
        ? Boolean(options.playlist)
        : options.playlist ?? parsedUrl.isPurePlaylist;

  options.signal?.throwIfAborted();
  await fsp.mkdir(outputDir, { recursive: true });

  const tempDir = resolveDownloadTempDir(outputDir, parsedUrl, isPlaylist, format, quality, options);
  await pruneDownloadCache(tempDir);
  options.signal?.throwIfAborted();

  // Keep long-running and paused downloads fresh across terminals. Use the
  // cache directory's own timestamp so no extra state file is needed.
  await touchDownloadCache(tempDir);
  const heartbeat = setInterval(touchDownloadCache, 60_000, tempDir);
  heartbeat.unref();
  try {
    const result = await downloadMedia(
      { parsedUrl, format, quality, outputDir, isPlaylist, tempDir }, options
    );
    if (!isPlaylist && result.files.length) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    return result;
  } finally {
    clearInterval(heartbeat);
    await touchDownloadCache(tempDir);
    await fsp.rmdir(tempDir).catch(() => {});
  }
}

async function downloadMedia({ parsedUrl, format, quality, outputDir, isPlaylist, tempDir }, options) {
  const resultFor = (files) => ({
    url: parsedUrl.url,
    isPlaylist,
    format,
    quality,
    outputDir,
    filePath: files[0]?.filePath || null,
    title: files[0]?.title || null,
    files,
  });

  if (canDownloadDirectly(parsedUrl, format, isPlaylist, options)) {
    const preferExistingYtDlpCache =
      !(await hasDirectPartial(tempDir)) && (await hasYtDlpPartials(tempDir));
    if (!preferExistingYtDlpCache) {
      try {
        const file = await downloadDirect(parsedUrl, {
          format,
          quality,
          maxHeight: QUALITY_HEIGHT_MAP[quality],
          outputDir,
          tempDir,
          signal: options.signal,
          pauseController: options.pauseController,
          onProgress: options.onProgress,
        });
        return resultFor([file]);
      } catch (err) {
        options.signal?.throwIfAborted();
        if (err?.name === "AbortError") throw err;
        if (!(err instanceof DirectDownloadUnavailable)) throw err;
      }
    }
  }

  options.signal?.throwIfAborted();

  const binaries = await ensureBinaries({
    ytDlpPath: options.ytDlpPath,
    ffmpegPath: options.ffmpegPath,
    binDir: options.binDir,
    needFfmpeg: true,
    signal: options.signal,
    pauseController: options.pauseController,
    onSetupProgress: options.onSetupProgress,
  });

  // Strip YouTube Radio/Mix query clutter (`&list=RD...&start_radio=1`) for single-video downloads
  // so yt-dlp hits only the single video endpoint instead of playlist/mix tabs.
  const effectiveYtDlpUrl =
    !isPlaylist &&
    parsedUrl.isYouTube &&
    parsedUrl.hasListParam &&
    /^[\w-]{11}$/.test(parsedUrl.videoId || "")
      ? `https://www.youtube.com/watch?v=${parsedUrl.videoId}`
      : parsedUrl.url;

  const buildArgsFor = (binInfo) =>
    buildYtDlpArgs(effectiveYtDlpUrl, {
      playlist: isPlaylist,
      format,
      quality,
      outputDir,
      tempDir,
      filenameTemplate: options.filenameTemplate,
      subtitles: options.subtitles,
      embedMetadata: options.embedMetadata,
      embedThumbnail: options.embedThumbnail,
      cookiesFromBrowser: options.cookiesFromBrowser,
      cookiesFile: options.cookiesFile,
      proxy: options.proxy,
      playlistStart: options.playlistStart,
      playlistEnd: options.playlistEnd,
      playlistItems: options.playlistItems,
      extraArgs: options.extraArgs,
      rawOutput: options.verbose || options.rawOutput,
      binaries: binInfo,
    });

  const runOptions = {
    cwd: outputDir,
    playlist: isPlaylist,
    rawOutput: options.verbose || options.rawOutput,
    targetUrl: effectiveYtDlpUrl,
    signal: options.signal,
    pauseController: options.pauseController,
    onProgress: options.onProgress,
  };

  try {
    const execResult = await executeYtDlp(binaries.ytDlpPath, buildArgsFor(binaries), runOptions);
    return resultFor(execResult.files);
  } catch (err) {
    const canAutoHeal =
      options.autoUpdateOnError !== false &&
      binaries.ytDlpSource !== "custom" &&
      err?.name !== "AbortError" &&
      isPotentialOutdatedExtractorError(err?.message || "");

    if (!canAutoHeal) {
      throw err;
    }

    const updated = await updateBinaries({
      binDir: options.binDir,
      signal: options.signal,
      pauseController: options.pauseController,
      onSetupProgress: options.onSetupProgress,
    }).catch(() => null);

    if (!updated || (!updated.updated && binaries.ytDlpSource === "managed")) {
      throw err;
    }

    const refreshedBinaries = {
      ...binaries,
      ytDlpPath: updated.ytDlpPath,
      ytDlpSource: "managed",
    };

    const retryResult = await executeYtDlp(
      refreshedBinaries.ytDlpPath,
      buildArgsFor(refreshedBinaries),
      runOptions
    );
    return resultFor(retryResult.files);
  }
}

/**
 * Download a single YouTube/media video.
 * Fully backward-compatible with `ytsave@1.x` (`downloadVideo(url, { format, output })`).
 *
 * @param {string} url
 * @param {import("./index.js").DownloadOptions} [options]
 */
export async function downloadVideo(url, options = {}) {
  return runDownload(url, options, { forceMode: "video" });
}

/**
 * Download an entire YouTube playlist.
 * Fully backward-compatible with `ytsave@1.x` (`downloadPlaylist(url, { format, output })`).
 *
 * @param {string} url
 * @param {import("./index.js").DownloadOptions} [options]
 */
export async function downloadPlaylist(url, options = {}) {
  return runDownload(url, { ...options, playlist: true }, { forceMode: "playlist" });
}

/**
 * Smart download function that automatically downloads a playlist for `/playlist?list=...` URLs
 * and a single video for `/watch?v=...` URLs (unless `options.playlist` overrides it).
 *
 * @param {string} url
 * @param {import("./index.js").DownloadOptions} [options]
 */
export async function download(url, options = {}) {
  return runDownload(url, options);
}

/**
 * Fetch metadata for a YouTube video or playlist without downloading media files.
 *
 * @param {string} url
 * @param {{
 *   playlist?: boolean,
 *   cookiesFromBrowser?: string,
 *   cookiesFile?: string,
 *   proxy?: string,
 *   ytDlpPath?: string,
 *   binDir?: string,
 *   signal?: AbortSignal,
 *   onSetupProgress?: (event: any) => void
 * }} [options]
 */
export async function getVideoInfo(url, options = {}) {
  const parsedUrl = parseMediaUrl(url);
  const binaries = await ensureBinaries({
    ytDlpPath: options.ytDlpPath,
    binDir: options.binDir,
    needFfmpeg: false,
    signal: options.signal,
    onSetupProgress: options.onSetupProgress,
  });

  const isPlaylist = options.playlist ?? parsedUrl.isPurePlaylist;
  const args = [
    "--ignore-config",
    "--dump-single-json",
    "--no-warnings",
    "--js-runtimes",
    `node:${binaries.nodePath}`,
  ];

  if (isPlaylist) {
    args.push("--yes-playlist", "--flat-playlist");
  } else {
    args.push("--no-playlist");
  }

  const cookiesFromBrowser =
    options.cookiesFromBrowser || process.env.YTSAVE_COOKIES_FROM_BROWSER;
  if (cookiesFromBrowser) {
    args.push("--cookies-from-browser", cookiesFromBrowser);
  }
  if (options.cookiesFile) {
    args.push("--cookies", path.resolve(process.cwd(), options.cookiesFile));
  }
  if (options.proxy) {
    args.push("--proxy", options.proxy);
  }

  const effectiveInfoUrl =
    !isPlaylist &&
    parsedUrl.isYouTube &&
    parsedUrl.hasListParam &&
    /^[\w-]{11}$/.test(parsedUrl.videoId || "")
      ? `https://www.youtube.com/watch?v=${parsedUrl.videoId}`
      : parsedUrl.url;

  args.push("--", effectiveInfoUrl);

  const resolved = resolveSpawnCommand(binaries.ytDlpPath, args);
  const useGroup = process.platform !== "win32";

  const rawJson = await new Promise((resolve, reject) => {
    const child = spawn(resolved.file, resolved.args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: useGroup,
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let aborted = false;
    let stopPromise = null;

    const onAbort = () => {
      aborted = true;
      stopPromise = terminateChildProcess(child, { useGroup, gracefulSignal: "SIGTERM" });
    };

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (c) => stdoutChunks.push(c));
    child.stderr.on("data", (c) => stderrChunks.push(c));
    child.on("error", (err) => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });
    child.on("close", async (code) => {
      options.signal?.removeEventListener("abort", onAbort);
      if (stopPromise) await stopPromise.catch(() => {});
      if (aborted) {
        reject(createAbortError("Metadata request cancelled"));
        return;
      }
      if (code !== 0) {
        const msg = formatYtDlpError(
          Buffer.concat(stderrChunks)
            .toString("utf8")
            .trim()
            .replace(/^ERROR:\s*/i, ""),
          effectiveInfoUrl
        );
        reject(new Error(msg || `yt-dlp exited with code ${code}`));
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });
  });

  const data = JSON.parse(rawJson);

  if (data._type === "playlist" || Array.isArray(data.entries)) {
    const entries = (data.entries || []).filter(Boolean).map((entry, index) => ({
      index: index + 1,
      id: entry.id || null,
      title: entry.title || null,
      duration: typeof entry.duration === "number" ? entry.duration : null,
      url: entry.url || (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : null),
      uploader: entry.uploader || entry.channel || null,
    }));

    return {
      type: "playlist",
      id: data.id || parsedUrl.playlistId || null,
      title: data.title || null,
      uploader: data.uploader || data.channel || null,
      entryCount: data.playlist_count ?? entries.length,
      webpageUrl: data.webpage_url || parsedUrl.url,
      entries,
    };
  }

  const heights = Array.from(
    new Set(
      (data.formats || [])
        .map((f) => f.height)
        .filter((h) => typeof h === "number" && h >= 144)
    )
  ).sort((a, b) => b - a);

  return {
    type: "video",
    id: data.id || parsedUrl.videoId || null,
    title: data.title || null,
    description: data.description || null,
    uploader: data.uploader || data.channel || null,
    channelUrl: data.channel_url || data.uploader_url || null,
    duration: typeof data.duration === "number" ? data.duration : null,
    viewCount: typeof data.view_count === "number" ? data.view_count : null,
    uploadDate: data.upload_date || null,
    thumbnail: data.thumbnail || null,
    webpageUrl: data.webpage_url || parsedUrl.url,
    availableResolutions: heights.map((h) => `${h}p`),
  };
}
