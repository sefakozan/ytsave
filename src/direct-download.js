import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

export class DirectDownloadUnavailable extends Error {}

const PARTIAL_FILE = "direct.part";
const PARTIAL_META = "direct.json";

const HIGH_RES_MERGE_QUALITIES = new Set(["1080p", "1440p", "2k", "2160p", "4k"]);

export function canDownloadDirectly(media, format, playlist, options) {
  const quality = String(options.quality || "best").trim().toLowerCase();
  // YouTube serves >=1080p MP4 exclusively as separate video+audio tracks; go straight to yt-dlp
  // instead of making a redundant unauthenticated watch-page request first.
  if (format === "mp4" && HIGH_RES_MERGE_QUALITIES.has(quality)) {
    return false;
  }
  return (
    media.isYouTube &&
    /^[\w-]{11}$/.test(media.videoId || "") &&
    !playlist &&
    ["mp4", "m4a"].includes(format) &&
    !options.filenameTemplate &&
    !options.subtitles &&
    !options.embedMetadata &&
    !options.embedThumbnail &&
    !options.cookiesFromBrowser &&
    !process.env.YTSAVE_COOKIES_FROM_BROWSER &&
    !options.cookiesFile &&
    !options.proxy &&
    !options.ytDlpPath &&
    !options.ffmpegPath &&
    !process.env.YTSAVE_YTDLP_PATH &&
    !process.env.YTSAVE_FFMPEG_PATH &&
    !options.verbose &&
    !options.rawOutput &&
    !options.extraArgs?.length
  );
}

export function parsePlayerResponse(html) {
  const assignment =
    /(?:\b(?:var\s+)?ytInitialPlayerResponse|window\["ytInitialPlayerResponse"\])\s*=\s*(?=\{)/.exec(
      html
    );
  if (!assignment) return null;

  const start = assignment.index + assignment[0].length;
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}]/g;
  let depth = 0;
  for (const { 0: token, index } of html.slice(start).matchAll(tokens)) {
    if (token === "{") depth++;
    if (token === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, start + index + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function mediaUrl(stream) {
  try {
    const url = new URL(stream.url);
    if (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      (url.hostname === "googlevideo.com" || url.hostname.endsWith(".googlevideo.com"))
    ) {
      return url;
    }
  } catch {
    return null;
  }
  return null;
}

export function selectDirectStream(data, format, quality, maxHeight) {
  const progressive = data?.formats ?? [];
  const adaptive = data?.adaptiveFormats ?? [];
  const candidates = format === "mp4" ? [...progressive, ...adaptive] : adaptive;
  const mime = format === "mp4" ? "video/mp4" : "audio/mp4";
  const score = format === "mp4" ? (stream) => stream.height : (stream) => stream.bitrate;
  const supportsContainer = (stream) => stream.mimeType?.split(";")[0] === mime;
  const eligible = candidates.filter(
    (stream) =>
      (supportsContainer(stream) || (format === "mp4" && maxHeight >= 1440)) &&
      Number.isFinite(score(stream)) &&
      (!maxHeight || stream.height <= maxHeight)
  );
  const direction = quality === "worst" ? 1 : -1;
  eligible.sort((a, b) => direction * (score(a) - score(b) || a.bitrate - b.bitrate));

  // A direct file must match the selected quality. Leave separate tracks and
  // bitrate conversion to yt-dlp instead of silently downgrading the result.
  if (format === "m4a" && /^\d+k$/.test(quality)) return null;
  const best = eligible[0];
  if (!best) return null;
  return (
    eligible.find(
      (stream) =>
        supportsContainer(stream) &&
        score(stream) === score(best) &&
        (format !== "mp4" ||
          (progressive.includes(stream) &&
            stream.audioQuality &&
            /\bavc[13]\b/i.test(stream.mimeType) &&
            /\bmp4a\b/i.test(stream.mimeType) &&
            supportsContainer(best))) &&
        mediaUrl(stream)
    ) ?? null
  );
}

function safeFilename(title, id, format, outputDir = "") {
  let name = title
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .trim()
    .replace(/^[.]+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    name = "_" + name;
  }

  // Keep full output path safely within Windows MAX_PATH limits while allowing up to 200 UTF-8 bytes.
  const winLimit =
    process.platform === "win32" && outputDir
      ? Math.max(40, 245 - outputDir.length - format.length)
      : 200;
  const maxBytes = Math.min(200, winLimit);

  let bytes = 0;
  let end = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    end += character.length;
  }
  name = name.slice(0, end).replace(/[. ]+$/g, "");
  return `${name || id}.${format}`;
}

async function fetchYouTube(url, signal, headers) {
  const response = await fetch(url, {
    signal,
    redirect: "manual",
    headers,
  });
  if (response.ok) return response;

  await response.body?.cancel();
  if (
    (response.status >= 300 && response.status < 400) ||
    [400, 401, 403, 404, 410, 416, 429, 451].includes(response.status)
  ) {
    const err = new DirectDownloadUnavailable(`YouTube returned HTTP ${response.status}`);
    err.statusCode = response.status;
    throw err;
  }
  throw new Error(`YouTube returned HTTP ${response.status}`);
}

async function validateMp4Container(filePath) {
  const handle = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.toString("ascii", 4) !== "ftyp") {
      throw new DirectDownloadUnavailable("YouTube returned an invalid MP4 container");
    }
  } finally {
    await handle.close();
  }
}

/**
 * Atomically publish a completed file to `destPath` without overwriting an existing file,
 * falling back cleanly across filesystems/volumes (`EXDEV`) or non-hardlink drives (`EPERM`/`ENOTSUP`).
 * @param {string} partialPath
 * @param {string} destPath
 */
async function publishCompletedFile(partialPath, destPath) {
  try {
    await fsp.link(partialPath, destPath);
    return;
  } catch (err) {
    if (err.code === "EEXIST" && (await fsp.lstat(destPath)).isFile()) {
      return;
    }
    if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"].includes(err.code)) {
      throw err;
    }
  }

  const existing = await fsp.lstat(destPath).catch(() => null);
  if (existing?.isFile()) return;

  const siblingTmp = path.join(
    path.dirname(destPath),
    `.ytsave-tmp-${process.pid}-${Date.now().toString(36)}`
  );
  try {
    await fsp.copyFile(partialPath, siblingTmp);
    const raceCheck = await fsp.lstat(destPath).catch(() => null);
    if (!raceCheck?.isFile()) {
      await fsp.rename(siblingTmp, destPath);
    }
  } finally {
    await fsp.rm(siblingTmp, { force: true }).catch(() => {});
  }
}

function parseContentRangeStart(headerValue) {
  if (!headerValue) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerValue.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const total = match[3] === "*" ? null : Number(match[3]);
  return {
    start: Number.isFinite(start) ? start : null,
    total: Number.isFinite(total) && total > 0 ? total : null,
  };
}

async function readResumeOffset(partialPath, metaPath, expectedMeta) {
  try {
    const [stat, rawMeta] = await Promise.all([
      fsp.stat(partialPath),
      fsp.readFile(metaPath, "utf8"),
    ]);
    if (!stat.isFile() || stat.size <= 0) return 0;
    const meta = JSON.parse(rawMeta);
    const sameIdentity =
      meta.videoId === expectedMeta.videoId &&
      meta.format === expectedMeta.format &&
      (meta.itag == null || expectedMeta.itag == null || meta.itag === expectedMeta.itag);
    if (!sameIdentity) return 0;
    if (expectedMeta.streamLength > 0 && stat.size > expectedMeta.streamLength) {
      return 0;
    }
    return stat.size;
  } catch {
    return 0;
  }
}

export async function hasDirectPartial(tempDir) {
  if (!tempDir) return false;
  try {
    const stat = await fsp.stat(path.join(tempDir, PARTIAL_FILE));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export async function downloadDirect(
  media,
  { format, quality, maxHeight, outputDir, tempDir, signal, pauseController, onProgress }
) {
  await pauseController?.waitIfPaused(signal);

  const watchUrl = new URL("https://www.youtube.com/watch");
  watchUrl.searchParams.set("v", media.videoId);
  const page = await fetchYouTube(watchUrl, signal);
  const player = parsePlayerResponse(await page.text());
  if (
    player?.playabilityStatus?.status !== "OK" ||
    player.videoDetails?.videoId !== media.videoId ||
    player.videoDetails.isLive
  ) {
    throw new DirectDownloadUnavailable("YouTube did not expose a playable video");
  }

  const stream = selectDirectStream(player.streamingData, format, quality, maxHeight);
  if (!stream) {
    throw new DirectDownloadUnavailable("YouTube did not expose a matching direct stream");
  }

  const title = player.videoDetails.title || media.videoId;
  const filePath = path.join(outputDir, safeFilename(title, media.videoId, format, outputDir));
  const duration = Number.parseFloat(player.videoDetails.lengthSeconds);
  const streamLength = Number(stream.contentLength) > 0 ? Number(stream.contentLength) : null;

  if (streamLength) {
    const existingFile = await fsp.stat(filePath).catch(() => null);
    if (existingFile?.isFile() && existingFile.size === streamLength) {
      const validExisting = await validateMp4Container(filePath).then(
        () => true,
        () => false
      );
      if (validExisting) {
        onProgress?.({
          phase: "downloading",
          percent: 100,
          downloadedBytes: streamLength,
          totalBytes: streamLength,
          speedBytesPerSec: null,
          etaSeconds: 0,
          title,
          playlistIndex: null,
          playlistCount: null,
        });
        if (tempDir) {
          await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
        return {
          filePath,
          id: media.videoId,
          title,
          duration: Number.isFinite(duration) ? duration : null,
          ext: format,
        };
      }
    }
  }

  const usePersistentTemp = Boolean(tempDir);
  const workDir = usePersistentTemp
    ? tempDir
    : await fsp.mkdtemp(path.join(outputDir, ".ytsave-"));
  if (usePersistentTemp) {
    await fsp.mkdir(workDir, { recursive: true });
  }

  const partial = path.join(workDir, PARTIAL_FILE);
  const metaPath = path.join(workDir, PARTIAL_META);
  const streamItag = stream.itag ?? null;

  let completed = false;
  let discardPartial = false;

  try {
    let resumeOffset = usePersistentTemp
      ? await readResumeOffset(partial, metaPath, {
          videoId: media.videoId,
          format,
          itag: streamItag,
          streamLength,
        })
      : 0;

    if (streamLength && resumeOffset === streamLength) {
      try {
        await validateMp4Container(partial);
        onProgress?.({
          phase: "downloading",
          percent: 100,
          downloadedBytes: streamLength,
          totalBytes: streamLength,
          speedBytesPerSec: null,
          etaSeconds: 0,
          title,
          playlistIndex: null,
          playlistCount: null,
        });
        signal?.throwIfAborted();
        await publishCompletedFile(partial, filePath);
        completed = true;
        return {
          filePath,
          id: media.videoId,
          title,
          duration: Number.isFinite(duration) ? duration : null,
          ext: format,
        };
      } catch (err) {
        if (!(err instanceof DirectDownloadUnavailable)) throw err;
        resumeOffset = 0;
      }
    }

    let downloadedBytes = resumeOffset;
    let expected = streamLength;
    let reconnects = 0;

    while (true) {
      await pauseController?.waitIfPaused(signal);

      const rangeHeaders =
        downloadedBytes > 0 ? { Range: `bytes=${downloadedBytes}-` } : undefined;

      let response;
      try {
        response = await fetchYouTube(mediaUrl(stream), signal, rangeHeaders);
      } catch (err) {
        if (downloadedBytes > 0 && err instanceof DirectDownloadUnavailable && err.statusCode === 416) {
          downloadedBytes = 0;
          await fsp.rm(partial, { force: true }).catch(() => {});
          continue;
        }
        throw err;
      }

      const headerLength = Number(response.headers.get("content-length"));
      const contentType = response.headers.get("content-type")?.split(";")[0];
      const validType = ["video/mp4", "audio/mp4", "application/octet-stream"].includes(contentType);

      let writeFlags = "w";
      if (downloadedBytes > 0 && response.status === 206) {
        const rangeInfo = parseContentRangeStart(response.headers.get("content-range"));
        if (!response.body || !validType || (rangeInfo?.start !== null && rangeInfo?.start !== downloadedBytes)) {
          await response.body?.cancel();
          discardPartial = true;
          throw new DirectDownloadUnavailable("YouTube did not honor byte-range continuation");
        }
        expected =
          rangeInfo?.total ??
          streamLength ??
          (headerLength > 0 ? downloadedBytes + headerLength : null);
        writeFlags = "a";
      } else if (response.status === 200) {
        downloadedBytes = 0;
        expected = streamLength ?? (headerLength > 0 ? headerLength : null);
        if (
          !response.body ||
          !validType ||
          (expected && headerLength > 0 && expected !== headerLength)
        ) {
          await response.body?.cancel();
          discardPartial = true;
          throw new DirectDownloadUnavailable("YouTube did not return a complete MP4 stream");
        }
        if (usePersistentTemp) {
          await fsp.writeFile(
            metaPath,
            JSON.stringify({
              videoId: media.videoId,
              format,
              itag: streamItag,
              expectedBytes: expected,
            }),
            "utf8"
          );
        }
        writeFlags = "w";
      } else {
        await response.body?.cancel();
        throw new DirectDownloadUnavailable(`Unexpected HTTP status ${response.status}`);
      }

      let activeBytes = 0;
      let windowStarted = performance.now();
      let pausedDuringStream = false;
      let callbackError = null;
      const fileHandle = await fsp.open(partial, writeFlags);
      const reader = Readable.fromWeb(response.body);
      const onAbortStream = () => {
        reader.destroy(signal.reason);
      };
      signal?.addEventListener("abort", onAbortStream, { once: true });

      try {
        for await (const rawChunk of reader) {
          signal?.throwIfAborted();
          if (pauseController?.paused) {
            pausedDuringStream = true;
            await pauseController.waitIfPaused(signal);
            activeBytes = 0;
            windowStarted = performance.now();
          }

          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await fileHandle.write(
              chunk,
              offset,
              chunk.length - offset
            );
            offset += bytesWritten;
          }

          downloadedBytes += chunk.length;
          activeBytes += chunk.length;
          const elapsedSec = Math.max((performance.now() - windowStarted) / 1000, 0.001);
          const speedBytesPerSec = activeBytes / elapsedSec;
          try {
            onProgress?.({
              phase: "downloading",
              percent: expected ? Math.min(100, (downloadedBytes / expected) * 100) : null,
              downloadedBytes,
              totalBytes: expected,
              speedBytesPerSec,
              etaSeconds:
                expected && speedBytesPerSec > 0
                  ? Math.max(0, expected - downloadedBytes) / speedBytesPerSec
                  : null,
              title,
              playlistIndex: null,
              playlistCount: null,
            });
          } catch (cbErr) {
            callbackError = cbErr;
            throw cbErr;
          }

          if (pauseController?.paused) {
            pausedDuringStream = true;
            await pauseController.waitIfPaused(signal);
            activeBytes = 0;
            windowStarted = performance.now();
          }
          signal?.throwIfAborted();
        }
        break;
      } catch (streamErr) {
        await response.body?.cancel().catch(() => {});
        if (signal?.aborted || streamErr?.name === "AbortError" || callbackError) {
          if (callbackError) throw callbackError;
          signal?.throwIfAborted();
          throw streamErr;
        }
        // If an extended pause caused the idle TCP stream to drop, seamlessly reconnect via HTTP Range.
        if (usePersistentTemp && pausedDuringStream && reconnects < 2) {
          const stat = await fsp.stat(partial).catch(() => null);
          if (stat?.isFile() && stat.size > 0) {
            downloadedBytes = stat.size;
            reconnects++;
            continue;
          }
        }
        throw streamErr;
      } finally {
        signal?.removeEventListener("abort", onAbortStream);
        await fileHandle.close().catch(() => {});
      }
    }

    if (!downloadedBytes || (expected && downloadedBytes !== expected)) {
      discardPartial = true;
      throw new DirectDownloadUnavailable("YouTube returned an incomplete media file");
    }

    try {
      await validateMp4Container(partial);
    } catch (validationErr) {
      discardPartial = true;
      throw validationErr;
    }

    signal?.throwIfAborted();
    await publishCompletedFile(partial, filePath);
    completed = true;
  } finally {
    if (!usePersistentTemp || completed || discardPartial) {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    filePath,
    id: media.videoId,
    title,
    duration: Number.isFinite(duration) ? duration : null,
    ext: format,
  };
}
