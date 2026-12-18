import { createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export class DirectDownloadUnavailable extends Error {}

export function canDownloadDirectly(media, format, playlist, options) {
  return media.isYouTube && /^[\w-]{11}$/.test(media.videoId || "") &&
    !playlist && ["mp4", "m4a"].includes(format) &&
    !options.filenameTemplate && !options.subtitles && !options.embedMetadata &&
    !options.embedThumbnail && !options.cookiesFromBrowser && !options.cookiesFile &&
    !options.proxy && !options.ytDlpPath && !options.ffmpegPath &&
    !process.env.YTSAVE_YTDLP_PATH && !process.env.YTSAVE_FFMPEG_PATH &&
    !options.verbose && !options.rawOutput && !options.extraArgs?.length;
}

export function parsePlayerResponse(html) {
  const assignment = /(?:\b(?:var\s+)?ytInitialPlayerResponse|window\["ytInitialPlayerResponse"\])\s*=\s*(?=\{)/.exec(html);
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
    if (url.protocol === "https:" && !url.port && !url.username && !url.password &&
        (url.hostname === "googlevideo.com" || url.hostname.endsWith(".googlevideo.com"))) {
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
  const eligible = candidates.filter((stream) =>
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
  return eligible.find((stream) =>
    supportsContainer(stream) && score(stream) === score(best) &&
    (format !== "mp4" || (progressive.includes(stream) && stream.audioQuality &&
      (stream.fps ?? 0) >= (best.fps ?? 0) &&
      supportsContainer(best))) &&
    mediaUrl(stream)
  ) ?? null;
}

function safeFilename(title, id, format) {
  let name = title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_").trim()
    .replace(/^[.]+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) name = "_" + name;
  let bytes = 0;
  let end = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > 200) break;
    end += character.length;
  }
  name = name.slice(0, end).replace(/[. ]+$/g, "");
  return `${name || id}.${format}`;
}

async function fetchYouTube(url, signal) {
  const response = await fetch(url, { signal, redirect: "manual" });
  if (response.ok) return response;

  await response.body?.cancel();
  if ((response.status >= 300 && response.status < 400) ||
      [400, 401, 403, 404, 410, 429, 451].includes(response.status)) {
    throw new DirectDownloadUnavailable(`YouTube returned HTTP ${response.status}`);
  }
  throw new Error(`YouTube returned HTTP ${response.status}`);
}

export async function downloadDirect(media, { format, quality, maxHeight, outputDir, signal, onProgress }) {
  const watchUrl = new URL("https://www.youtube.com/watch");
  watchUrl.searchParams.set("v", media.videoId);
  const page = await fetchYouTube(watchUrl, signal);
  const player = parsePlayerResponse(await page.text());
  if (player?.playabilityStatus?.status !== "OK" ||
      player.videoDetails?.videoId !== media.videoId || player.videoDetails.isLive) {
    throw new DirectDownloadUnavailable("YouTube did not expose a playable video");
  }

  const stream = selectDirectStream(player.streamingData, format, quality, maxHeight);
  if (!stream) throw new DirectDownloadUnavailable("YouTube did not expose a matching direct stream");

  const title = player.videoDetails.title || media.videoId;
  const filePath = path.join(outputDir, safeFilename(title, media.videoId, format));
  const duration = Number.parseFloat(player.videoDetails.lengthSeconds);
  const temporary = await fsp.mkdtemp(path.join(outputDir, ".ytsave-"));
  const partial = path.join(temporary, "media");
  try {
    const response = await fetchYouTube(mediaUrl(stream), signal);
    const headerLength = Number(response.headers.get("content-length"));
    const streamLength = Number(stream.contentLength);
    const expected = streamLength > 0 ? streamLength : headerLength > 0 ? headerLength : null;
    const contentType = response.headers.get("content-type")?.split(";")[0];
    if (!response.body || response.status !== 200 ||
        !["video/mp4", "audio/mp4", "application/octet-stream"].includes(contentType) ||
        (expected && headerLength > 0 && expected !== headerLength)) {
      await response.body?.cancel();
      throw new DirectDownloadUnavailable("YouTube did not return a complete MP4 stream");
    }

    let downloadedBytes = 0;
    const started = Date.now();
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        downloadedBytes += chunk.length;
        const speedBytesPerSec = downloadedBytes / Math.max((Date.now() - started) / 1000, 0.001);
        onProgress?.({
          phase: "downloading",
          percent: expected ? Math.min(100, downloadedBytes / expected * 100) : null,
          downloadedBytes,
          totalBytes: expected,
          speedBytesPerSec,
          etaSeconds: expected ? Math.max(0, expected - downloadedBytes) / speedBytesPerSec : null,
          title,
          playlistIndex: null,
          playlistCount: null,
        });
        yield chunk;
      }
    }, createWriteStream(partial, { flags: "wx" }), { signal });

    if (!downloadedBytes || (expected && downloadedBytes !== expected)) {
      throw new DirectDownloadUnavailable("YouTube returned an incomplete media file");
    }
    const handle = await fsp.open(partial, "r");
    try {
      const header = Buffer.alloc(8);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || header.toString("ascii", 4) !== "ftyp") {
        throw new DirectDownloadUnavailable("YouTube returned an invalid MP4 container");
      }
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    // Publish the finished file atomically without overwriting an existing download.
    await fsp.link(partial, filePath).catch(async (err) => {
      if (err.code !== "EEXIST" || !(await fsp.lstat(filePath)).isFile()) throw err;
    });
  } finally {
    await fsp.rm(temporary, { recursive: true, force: true });
  }
  return { filePath, id: media.videoId, title, duration: Number.isFinite(duration) ? duration : null, ext: format };
}
