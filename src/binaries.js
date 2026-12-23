import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { createAbortError, resolveSpawnCommand, terminateChildProcess } from "./process.js";

const YTDLP_RELEASE_BASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const FFMPEG_RELEASE_TAG = "b6.1.1";
const FFMPEG_RELEASE_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}`;

/**
 * Minimum acceptable year for a system-installed yt-dlp binary before
 * ytsave prefers downloading a fresh standalone managed binary.
 */
const MIN_SYSTEM_YTDLP_YEAR = 2026;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let cachedPackageVersion = null;

export function getPackageVersion() {
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkgPath = path.resolve(__dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    cachedPackageVersion = pkg.version || "3.2.5";
  } catch {
    cachedPackageVersion = "3.2.5";
  }
  return cachedPackageVersion;
}

/**
 * Pinned SHA-256 digests for immutable eugeneware/ffmpeg-static b6.1.1 compressed assets.
 * Digests apply to the compressed `.gz` stream prior to decompression.
 */
export const FFMPEG_SHA256 = Object.freeze({
  "ffmpeg-darwin-arm64.gz": "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
  "ffmpeg-darwin-x64.gz": "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106",
  "ffmpeg-linux-arm.gz": "64b115a12f0ab77c277e3c418aae8b40ef881e75e746a0e2d066a206b9bc5172",
  "ffmpeg-linux-arm64.gz": "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
  "ffmpeg-linux-ia32.gz": "169b27c078a8ecedb814cac67afccf15a9868d63e9d74ef86088adefaa500d00",
  "ffmpeg-linux-x64.gz": "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
  "ffmpeg-win32-x64.gz": "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
  "ffprobe-darwin-arm64.gz": "d986a8ec7b030899fe66a8a288ed809a3543338705a3ce178cfb85869c5d80be",
  "ffprobe-darwin-x64.gz": "d4da574d6e2e197bd259b47d69cf262df9e312af24ad960444f6d806d3d4c186",
  "ffprobe-linux-arm.gz": "2471169c19fea00018413eebf188703c19ae5ab614477465146d4cdc7458b55d",
  "ffprobe-linux-arm64.gz": "2ab6aba60ee84412dff9188720703376cb4e7aaf7e0b5e43aa8249f2acae5bf8",
  "ffprobe-linux-ia32.gz": "a75c55bcaad1b0e79f2201d82b9cc43903d950857615f91baaea5ce92d756e63",
  "ffprobe-linux-x64.gz": "25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067",
  "ffprobe-win32-x64.gz": "f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d",
});

/** @type {Map<string, Promise<any>>} */
const inflightDownloads = new Map();
let metadataWriteChain = Promise.resolve();

/**
 * Check whether an existing managed binary file is non-empty and executable without spawning it.
 * Avoids redundant PyInstaller cold-unpack overhead on every invocation.
 * @param {string} filePath
 * @returns {boolean}
 */
function isReadyBinaryFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 65536) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect whether the current Linux system uses musl libc (e.g. Alpine Linux) rather than glibc.
 * @returns {boolean}
 */
export function isMuslLinux() {
  if (process.platform !== "linux") return false;
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
    const report = process.report?.getReport?.();
    const header = typeof report === "string" ? JSON.parse(report).header : report?.header;
    if (header && Object.prototype.hasOwnProperty.call(header, "glibcVersionRuntime")) {
      return !header.glibcVersionRuntime;
    }
  } catch {
    // Fall back to filesystem probe
  }
  try {
    const files = fs.readdirSync("/lib");
    return files.some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

/**
 * Resolve the OS-appropriate directory for ytsave's managed binaries.
 * Respects `YTSAVE_BIN_DIR` if set.
 * @param {string} [customDir]
 * @returns {string}
 */
export function getBinDir(customDir) {
  const override = customDir || process.env.YTSAVE_BIN_DIR;
  if (override) return path.resolve(override);

  const home = os.homedir();
  if (!home) return path.join(os.tmpdir(), "ytsave", "bin");

  if (process.platform === "darwin") {
    return path.join(home, "Library", "Caches", "ytsave", "bin");
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "ytsave", "bin");
  }
  const xdgCache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(xdgCache, "ytsave", "bin");
}

/**
 * Map a platform + CPU architecture to official standalone yt-dlp and ffmpeg asset names.
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 * @param {{musl?: boolean}} [opts]
 */
export function resolveBinaryTargets(platform = process.platform, arch = process.arch, opts = {}) {
  const isWin = platform === "win32";
  const exe = isWin ? ".exe" : "";
  const musl = opts.musl ?? (platform === "linux" ? isMuslLinux() : false);

  let ytDlpAsset;
  if (platform === "win32") {
    if (arch === "arm64") ytDlpAsset = "yt-dlp_arm64.exe";
    else if (arch === "ia32") ytDlpAsset = "yt-dlp_x86.exe";
    else if (arch === "x64") ytDlpAsset = "yt-dlp.exe";
  } else if (platform === "darwin") {
    if (arch === "arm64" || arch === "x64") ytDlpAsset = "yt-dlp_macos";
  } else if (platform === "linux") {
    if (arch === "x64") ytDlpAsset = musl ? "yt-dlp_musllinux" : "yt-dlp_linux";
    else if (arch === "arm64") ytDlpAsset = musl ? "yt-dlp_musllinux_aarch64" : "yt-dlp_linux_aarch64";
  }

  if (!ytDlpAsset) {
    throw new Error(`Unsupported platform/architecture for automatic yt-dlp setup: ${platform}-${arch}`);
  }

  let ffmpegSuffix;
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    ffmpegSuffix = `darwin-${arch}`;
  } else if (platform === "linux" && ["x64", "arm64", "arm", "ia32"].includes(arch)) {
    ffmpegSuffix = `linux-${arch}`;
  } else if (platform === "win32" && (arch === "x64" || arch === "arm64")) {
    // Windows 11 ARM64 transparently runs win32-x64 static ffmpeg binaries.
    ffmpegSuffix = "win32-x64";
  }

  if (!ffmpegSuffix) {
    throw new Error(`Unsupported platform/architecture for automatic ffmpeg setup: ${platform}-${arch}`);
  }

  const ffmpegAsset = `ffmpeg-${ffmpegSuffix}.gz`;
  const ffprobeAsset = `ffprobe-${ffmpegSuffix}.gz`;

  return {
    ytDlp: {
      binaryName: `yt-dlp${exe}`,
      assetName: ytDlpAsset,
      url: `${YTDLP_RELEASE_BASE}/${ytDlpAsset}`,
      sumsUrl: `${YTDLP_RELEASE_BASE}/SHA2-256SUMS`,
    },
    ffmpeg: {
      binaryName: `ffmpeg${exe}`,
      assetName: ffmpegAsset,
      url: `${FFMPEG_RELEASE_BASE}/${ffmpegAsset}`,
      sha256: FFMPEG_SHA256[ffmpegAsset],
    },
    ffprobe: {
      binaryName: `ffprobe${exe}`,
      assetName: ffprobeAsset,
      url: `${FFMPEG_RELEASE_BASE}/${ffprobeAsset}`,
      sha256: FFMPEG_SHA256[ffprobeAsset],
    },
  };
}

/**
 * Parse a `SHA2-256SUMS` manifest into a filename -> sha256 lookup map.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseSha256Sums(text) {
  const map = new Map();
  if (typeof text !== "string") return map;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

/**
 * Compute the SHA-256 hex digest of an existing file on disk.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Execute a binary quickly to retrieve stdout (e.g., `--version`) or return null if unavailable.
 * @param {string} command
 * @param {string[]} [args]
 * @param {number} [timeoutMs]
 * @returns {Promise<string | null>}
 */
export function probeCommand(command, args = ["--version"], timeoutMs = 30000) {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(val);
      }
    };

    const resolved = resolveSpawnCommand(command, args);
    let child;
    try {
      child = spawn(resolved.file, resolved.args, {
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      terminateChildProcess(child, { useGroup: false, gracefulSignal: "SIGKILL" }).finally(() => {
        finish(null);
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (d) => {
      if (stdout.length < 4096) stdout += d.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        finish(stdout.trim().split(/\r?\n/)[0].trim());
      } else {
        finish(null);
      }
    });
  });
}

/**
 * Locate a native executable on the system PATH.
 * On Windows, restricts to native PE extensions (`.exe`, `.com`) so `spawn(..., { shell: false })`
 * never triggers `EINVAL` on `.cmd`/`.bat` shims or exposes shell metacharacter parsing.
 * @param {string} binaryBaseName e.g. "yt-dlp", "ffmpeg", "ffprobe"
 * @returns {string | null}
 */
export function findOnPath(binaryBaseName) {
  const pathEnv = process.env.PATH || "";
  if (!pathEnv) return null;

  const isWin = process.platform === "win32";
  const extensions = isWin ? [".exe", ".EXE", ".com", ".COM"] : [""];

  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const hasExt = isWin && binaryBaseName.toLowerCase().endsWith(ext.toLowerCase());
      const candidate = path.join(dir, hasExt ? binaryBaseName : `${binaryBaseName}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

/**
 * Resolve a custom ffmpeg path that may point either to an executable file or to its parent directory.
 * @param {string} customPath
 * @returns {{ffmpegPath: string, ffprobePath: string | null, ffmpegDir: string}}
 */
function resolveCustomFfmpeg(customPath) {
  const resolved = path.resolve(customPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Configured ffmpeg binary does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  const ffmpegDir = stat.isDirectory() ? resolved : path.dirname(resolved);
  const exe = process.platform === "win32" ? ".exe" : "";
  const ffmpegPath = stat.isDirectory() ? path.join(resolved, `ffmpeg${exe}`) : resolved;
  const ffprobeCandidate = path.join(ffmpegDir, `ffprobe${exe}`);
  return {
    ffmpegPath,
    ffprobePath: fs.existsSync(ffprobeCandidate) ? ffprobeCandidate : null,
    ffmpegDir,
  };
}

/**
 * Perform a single HTTPS/HTTP GET request following redirects and rotating DNS A/AAAA records
 * across retry attempts so a single unreachable CDN IP never blocks binary setup.
 *
 * @param {string} url
 * @param {{signal?: AbortSignal, maxRedirects?: number, connectTimeoutMs?: number, idleTimeoutMs?: number, attempt?: number}} [options]
 * @returns {Promise<http.IncomingMessage>}
 */
function requestStreamOnce(url, options = {}) {
  const maxRedirects = options.maxRedirects ?? 10;
  const connectTimeoutMs = options.connectTimeoutMs ?? 8000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30000;
  const attempt = options.attempt ?? 0;

  return new Promise((resolve, reject) => {
    const client = url.startsWith("http://") ? http : https;
    let connected = false;

    const lookup = (hostname, lookupOpts, cb) => {
      dns.lookup(hostname, { ...lookupOpts, all: true }, (err, addresses) => {
        if (err || !Array.isArray(addresses) || addresses.length === 0) {
          dns.lookup(hostname, lookupOpts, cb);
          return;
        }
        const v4 = addresses.filter((a) => a.family === 4);
        const pool = v4.length > 0 ? v4 : addresses;
        const chosen = pool[attempt % pool.length];
        if (lookupOpts && lookupOpts.all) {
          cb(null, [chosen]);
        } else {
          cb(null, chosen.address, chosen.family);
        }
      });
    };

    const connectTimer = setTimeout(() => {
      if (!connected) {
        req.destroy(new Error(`Connection timed out after ${connectTimeoutMs}ms: ${url}`));
      }
    }, connectTimeoutMs);

    const req = client.get(
      url,
      {
        headers: {
          "User-Agent": `ytsave/${getPackageVersion()} (+https://github.com/sefakozan/ytsave)`,
          Accept: "*/*",
        },
        lookup,
        signal: options.signal,
      },
      (res) => {
        connected = true;
        clearTimeout(connectTimer);

        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) {
            reject(new Error(`Too many redirects while fetching ${url}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(
            requestStreamOnce(nextUrl, {
              ...options,
              maxRedirects: maxRedirects - 1,
            })
          );
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          const httpErr = new Error(`HTTP ${status} while downloading ${url}`);
          httpErr.statusCode = status;
          reject(httpErr);
          return;
        }

        res.setTimeout(idleTimeoutMs, () => {
          res.destroy(new Error(`Stream stalled for ${idleTimeoutMs}ms: ${url}`));
        });

        resolve(res);
      }
    );

    req.on("error", (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });
  });
}

/**
 * Execute an async network operation with automatic retries and CDN IP rotation.
 * @template T
 * @param {(attempt: number) => Promise<T>} operation
 * @param {{retries?: number, signal?: AbortSignal}} [options]
 * @returns {Promise<T>}
 */
async function withNetworkRetry(operation, options = {}) {
  const retries = options.retries ?? 3;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options.signal?.aborted) {
      throw createAbortError("Operation cancelled");
    }
    try {
      return await operation(attempt);
    } catch (err) {
      lastErr = err;
      if (err?.name === "AbortError") throw err;
      if (err?.statusCode && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
        throw err;
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * Fetch a small UTF-8 text resource over HTTPS with automatic retry.
 * @param {string} url
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<string>}
 */
async function fetchText(url, options = {}) {
  return withNetworkRetry(
    async (attempt) => {
      const res = await requestStreamOnce(url, { ...options, attempt });
      const chunks = [];
      for await (const chunk of res) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    },
    { retries: 3, signal: options.signal }
  );
}

/**
 * Atomically download a binary (optionally `.gz` compressed), verify its SHA-256 digest,
 * mark it executable (`0o755`), and move it into place.
 *
 * @param {{
 *   url: string,
 *   destPath: string,
 *   expectedSha256?: string,
 *   gunzip?: boolean,
 *   label: string,
 *   signal?: AbortSignal,
 *   pauseController?: import("./process.js").PauseController,
 *   onProgress?: (event: {binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}) => void
 * }} params
 */
async function downloadVerifiedBinary(params) {
  const { url, destPath, expectedSha256, gunzip = false, label, signal, pauseController, onProgress } =
    params;
  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  return withNetworkRetry(
    async (attempt) => {
      await pauseController?.waitIfPaused(signal);
      const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
      const tmpPath = `${destPath}.tmp.${uniqueSuffix}`;

      try {
        const res = await requestStreamOnce(url, {
          signal,
          connectTimeoutMs: 8000,
          idleTimeoutMs: 30000,
          attempt,
        });
        const totalHeader = res.headers["content-length"];
        const totalBytes = totalHeader ? Number.parseInt(totalHeader, 10) || null : null;

        const hash = createHash("sha256");
        let downloadedBytes = 0;
        let lastEmit = 0;

        const forwardChunk = (chunk, cb) => {
          hash.update(chunk);
          downloadedBytes += chunk.length;
          if (onProgress) {
            const now = Date.now();
            if (now - lastEmit >= 120 || (totalBytes && downloadedBytes >= totalBytes)) {
              lastEmit = now;
              const percent = totalBytes
                ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                : null;
              onProgress({ binary: label, downloadedBytes, totalBytes, percent });
            }
          }
          cb(null, chunk);
        };

        const meter = new Transform({
          transform(chunk, _enc, cb) {
            if (pauseController?.paused) {
              res.setTimeout(0);
              pauseController.waitIfPaused(signal).then(
                () => {
                  res.setTimeout(30000, () => {
                    res.destroy(new Error(`Stream stalled for 30000ms: ${url}`));
                  });
                  forwardChunk(chunk, cb);
                },
                (err) => cb(err)
              );
              return;
            }
            forwardChunk(chunk, cb);
          },
        });

        const outStream = fs.createWriteStream(tmpPath, { mode: 0o755 });
        if (gunzip) {
          await pipeline(res, meter, createGunzip(), outStream);
        } else {
          await pipeline(res, meter, outStream);
        }

        const actualSha256 = hash.digest("hex");
        if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
          const integrityErr = new Error(
            `Integrity check failed for ${label}: expected SHA-256 ${expectedSha256}, received ${actualSha256}`
          );
          integrityErr.statusCode = 422;
          throw integrityErr;
        }

        if (process.platform !== "win32") {
          await fsp.chmod(tmpPath, 0o755);
        }

        try {
          await fsp.rename(tmpPath, destPath);
        } catch (renameErr) {
          if (process.platform === "win32") {
            await fsp.rm(destPath, { force: true });
            await fsp.rename(tmpPath, destPath);
          } else {
            throw renameErr;
          }
        }

        return { path: destPath, sha256: actualSha256 };
      } catch (err) {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    },
    { retries: 3, signal }
  );
}

/**
 * Deduplicate concurrent downloads for the same target path within the current process.
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withDownloadLock(key, fn) {
  const existing = inflightDownloads.get(key);
  if (existing) return existing;
  const promise = fn().finally(() => {
    inflightDownloads.delete(key);
  });
  inflightDownloads.set(key, promise);
  return promise;
}

/**
 * Read cached binary metadata if present.
 * @param {string} binDir
 * @returns {Promise<Record<string, any>>}
 */
async function readMetadata(binDir) {
  try {
    const raw = await fsp.readFile(path.join(binDir, "metadata.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Write cached binary metadata cleanly (serialized across concurrent downloads).
 * @param {string} binDir
 * @param {Record<string, any>} patch
 */
function updateMetadata(binDir, patch) {
  metadataWriteChain = metadataWriteChain
    .then(async () => {
      await fsp.mkdir(binDir, { recursive: true });
      const current = await readMetadata(binDir);
      const merged = { ...current, ...patch };
      await fsp.writeFile(
        path.join(binDir, "metadata.json"),
        JSON.stringify(merged, null, 2),
        "utf8"
      );
    })
    .catch(() => {});
  return metadataWriteChain;
}

/**
 * Check whether a yt-dlp version string (e.g. `2026.12.12`) meets the minimum freshness threshold.
 * @param {string | null} versionStr
 * @returns {boolean}
 */
export function isYtDlpVersionFresh(versionStr) {
  if (!versionStr) return false;
  const match = versionStr.match(/^(\d{4})\.(\d{2})\.(\d{2})/);
  if (!match) return true;
  const year = Number.parseInt(match[1], 10);
  return year >= MIN_SYSTEM_YTDLP_YEAR;
}

/**
 * Ensure `yt-dlp` is available, automatically downloading the official standalone binary
 * (which embeds Python and requires zero external runtime setup) if missing or outdated.
 *
 * @param {{
 *   ytDlpPath?: string,
 *   binDir?: string,
 *   forceDownload?: boolean,
 *   signal?: AbortSignal,
 *   pauseController?: import("./process.js").PauseController,
 *   onSetupProgress?: (event: {binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}) => void
 * }} [options]
 * @returns {Promise<{path: string, source: "custom" | "managed" | "system", version?: string}>}
 */
export async function ensureYtDlp(options = {}) {
  const customPath = options.ytDlpPath || process.env.YTSAVE_YTDLP_PATH;
  if (customPath) {
    const resolved = path.resolve(customPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Configured yt-dlp binary does not exist: ${resolved}`);
    }
    return { path: resolved, source: "custom" };
  }

  const binDir = getBinDir(options.binDir);
  const targets = resolveBinaryTargets();
  const managedPath = path.join(binDir, targets.ytDlp.binaryName);

  if (!options.forceDownload && isReadyBinaryFile(managedPath)) {
    const meta = await readMetadata(binDir);
    return {
      path: managedPath,
      source: "managed",
      version: meta?.ytDlp?.version || undefined,
    };
  }

  if (!options.forceDownload) {
    const sysPath = findOnPath("yt-dlp");
    if (sysPath) {
      const ver = await probeCommand(sysPath, ["--version"]);
      if (ver && isYtDlpVersionFresh(ver)) {
        return { path: sysPath, source: "system", version: ver };
      }
    }
  }

  return withDownloadLock(managedPath, async () => {
    const sumsText = await fetchText(targets.ytDlp.sumsUrl, { signal: options.signal });
    const sumsMap = parseSha256Sums(sumsText);
    const expectedSha256 = sumsMap.get(targets.ytDlp.assetName);
    if (!expectedSha256) {
      throw new Error(
        `Could not find SHA-256 checksum for ${targets.ytDlp.assetName} in official release manifest`
      );
    }

    if (isReadyBinaryFile(managedPath)) {
      const currentSha = await computeFileSha256(managedPath).catch(() => null);
      if (currentSha === expectedSha256) {
        const meta = await readMetadata(binDir);
        const ver = meta?.ytDlp?.version || (await probeCommand(managedPath, ["--version"]));
        if (ver) {
          return { path: managedPath, source: "managed", version: ver, upToDate: true };
        }
      }
    }

    await downloadVerifiedBinary({
      url: targets.ytDlp.url,
      destPath: managedPath,
      expectedSha256,
      gunzip: false,
      label: "yt-dlp",
      signal: options.signal,
      pauseController: options.pauseController,
      onProgress: options.onSetupProgress,
    });

    const version = (await probeCommand(managedPath, ["--version"])) || "unknown";
    await updateMetadata(binDir, {
      ytDlp: {
        version,
        sha256: expectedSha256,
        asset: targets.ytDlp.assetName,
        updatedAt: new Date().toISOString(),
      },
    });

    return { path: managedPath, source: "managed", version, updated: true };
  });
}

/**
 * Ensure `ffmpeg` and `ffprobe` are available, reusing system installations when both exist
 * or automatically downloading verified static builds into ytsave's cache directory.
 *
 * @param {{
 *   ffmpegPath?: string,
 *   binDir?: string,
 *   forceDownload?: boolean,
 *   signal?: AbortSignal,
 *   pauseController?: import("./process.js").PauseController,
 *   onSetupProgress?: (event: {binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}) => void
 * }} [options]
 * @returns {Promise<{ffmpegPath: string, ffprobePath: string | null, ffmpegDir: string, source: "custom" | "managed" | "system"}>}
 */
export async function ensureFfmpeg(options = {}) {
  const customFfmpeg = options.ffmpegPath || process.env.YTSAVE_FFMPEG_PATH;
  if (customFfmpeg) {
    return {
      ...resolveCustomFfmpeg(customFfmpeg),
      source: "custom",
    };
  }

  const binDir = getBinDir(options.binDir);
  const targets = resolveBinaryTargets();
  const managedFfmpeg = path.join(binDir, targets.ffmpeg.binaryName);
  const managedFfprobe = path.join(binDir, targets.ffprobe.binaryName);

  if (
    !options.forceDownload &&
    isReadyBinaryFile(managedFfmpeg) &&
    isReadyBinaryFile(managedFfprobe)
  ) {
    return {
      ffmpegPath: managedFfmpeg,
      ffprobePath: managedFfprobe,
      ffmpegDir: binDir,
      source: "managed",
    };
  }

  if (!options.forceDownload) {
    const sysFfmpeg = findOnPath("ffmpeg");
    const sysFfprobe = findOnPath("ffprobe");
    if (sysFfmpeg && sysFfprobe) {
      const ok = await probeCommand(sysFfmpeg, ["-version"]);
      if (ok) {
        const sameDir = path.dirname(sysFfmpeg) === path.dirname(sysFfprobe);
        return {
          ffmpegPath: sysFfmpeg,
          ffprobePath: sysFfprobe,
          ffmpegDir: sameDir ? path.dirname(sysFfmpeg) : sysFfmpeg,
          source: "system",
        };
      }
    }
  }

  return withDownloadLock(`${managedFfmpeg}+${managedFfprobe}`, async () => {
    const tasks = [];
    if (!isReadyBinaryFile(managedFfmpeg) || options.forceDownload) {
      tasks.push(
        downloadVerifiedBinary({
          url: targets.ffmpeg.url,
          destPath: managedFfmpeg,
          expectedSha256: targets.ffmpeg.sha256,
          gunzip: true,
          label: "ffmpeg",
          signal: options.signal,
          pauseController: options.pauseController,
          onProgress: options.onSetupProgress,
        })
      );
    }

    if (!isReadyBinaryFile(managedFfprobe) || options.forceDownload) {
      tasks.push(
        downloadVerifiedBinary({
          url: targets.ffprobe.url,
          destPath: managedFfprobe,
          expectedSha256: targets.ffprobe.sha256,
          gunzip: true,
          label: "ffprobe",
          signal: options.signal,
          pauseController: options.pauseController,
          onProgress: options.onSetupProgress,
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }

    await updateMetadata(binDir, {
      ffmpeg: {
        release: FFMPEG_RELEASE_TAG,
        ffmpegAsset: targets.ffmpeg.assetName,
        ffprobeAsset: targets.ffprobe.assetName,
        updatedAt: new Date().toISOString(),
      },
    });

    return {
      ffmpegPath: managedFfmpeg,
      ffprobePath: managedFfprobe,
      ffmpegDir: binDir,
      source: "managed",
    };
  });
}

/**
 * Ensure all required media binaries (`yt-dlp`, `ffmpeg`, `ffprobe`) are ready to execute.
 * Automatically downloads standalone binaries on first use with zero Python or manual setup.
 *
 * @param {{
 *   ytDlpPath?: string,
 *   ffmpegPath?: string,
 *   binDir?: string,
 *   needFfmpeg?: boolean,
 *   forceDownload?: boolean,
 *   signal?: AbortSignal,
 *   pauseController?: import("./process.js").PauseController,
 *   onSetupProgress?: (event: {binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}) => void
 * }} [options]
 */
export async function ensureBinaries(options = {}) {
  const needFfmpeg = options.needFfmpeg !== false;
  const [ytDlp, ffmpeg] = await Promise.all([
    ensureYtDlp(options),
    needFfmpeg ? ensureFfmpeg(options) : Promise.resolve(null),
  ]);

  return {
    ytDlpPath: ytDlp.path,
    ytDlpSource: ytDlp.source,
    ytDlpVersion: ytDlp.version,
    ffmpegPath: ffmpeg?.ffmpegPath ?? null,
    ffprobePath: ffmpeg?.ffprobePath ?? null,
    ffmpegLocation: ffmpeg?.ffmpegDir ?? null,
    ffmpegSource: ffmpeg?.source ?? null,
    nodePath: process.execPath,
    binDir: getBinDir(options.binDir),
  };
}

/**
 * Update ytsave's managed `yt-dlp` binary to the latest official GitHub release
 * and ensure `ffmpeg` + `ffprobe` are present.
 *
 * @param {{
 *   binDir?: string,
 *   signal?: AbortSignal,
 *   pauseController?: import("./process.js").PauseController,
 *   onSetupProgress?: (event: {binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}) => void
 * }} [options]
 */
export async function updateBinaries(options = {}) {
  const ytDlp = await ensureYtDlp({ ...options, forceDownload: true });
  const ffmpeg = await ensureFfmpeg(options);
  return {
    ytDlpPath: ytDlp.path,
    ytDlpVersion: ytDlp.version,
    updated: Boolean(ytDlp.updated),
    upToDate: Boolean(ytDlp.upToDate),
    ffmpegPath: ffmpeg.ffmpegPath,
    ffmpegSource: ffmpeg.source,
    binDir: getBinDir(options.binDir),
  };
}

/**
 * Inspect the current binary environment without downloading anything (`ytsave doctor`).
 * @param {{ytDlpPath?: string, ffmpegPath?: string, binDir?: string}} [options]
 */
export async function getBinaryStatus(options = {}) {
  const binDir = getBinDir(options.binDir);
  let targets = null;
  let targetError = null;
  try {
    targets = resolveBinaryTargets();
  } catch (err) {
    targetError = err.message;
  }

  const managedYtDlp = targets ? path.join(binDir, targets.ytDlp.binaryName) : null;
  const managedFfmpeg = targets ? path.join(binDir, targets.ffmpeg.binaryName) : null;
  const managedFfprobe = targets ? path.join(binDir, targets.ffprobe.binaryName) : null;

  const sysYtDlp = findOnPath("yt-dlp");
  const sysFfmpeg = findOnPath("ffmpeg");
  const sysFfprobe = findOnPath("ffprobe");

  const customYtDlp = options.ytDlpPath || process.env.YTSAVE_YTDLP_PATH;
  const activeYtDlpPath = customYtDlp
    ? path.resolve(customYtDlp)
    : managedYtDlp && fs.existsSync(managedYtDlp)
      ? managedYtDlp
      : sysYtDlp;

  const customFfmpegInput = options.ffmpegPath || process.env.YTSAVE_FFMPEG_PATH;
  let customFfmpegResolved = null;
  if (customFfmpegInput) {
    try {
      customFfmpegResolved = resolveCustomFfmpeg(customFfmpegInput);
    } catch {
      customFfmpegResolved = { ffmpegPath: path.resolve(customFfmpegInput), ffprobePath: null };
    }
  }

  const activeFfmpegPath = customFfmpegResolved
    ? customFfmpegResolved.ffmpegPath
    : managedFfmpeg && fs.existsSync(managedFfmpeg)
      ? managedFfmpeg
      : sysFfmpeg;

  const activeFfprobePath = customFfmpegResolved
    ? customFfmpegResolved.ffprobePath || sysFfprobe
    : managedFfprobe && fs.existsSync(managedFfprobe)
      ? managedFfprobe
      : sysFfprobe;

  const meta = await readMetadata(binDir);
  const cachedManagedYtDlpVersion =
    managedYtDlp &&
    activeYtDlpPath === managedYtDlp &&
    isReadyBinaryFile(managedYtDlp) &&
    meta?.ytDlp?.version
      ? meta.ytDlp.version
      : null;

  const [ytDlpVersion, ffmpegVersion] = await Promise.all([
    cachedManagedYtDlpVersion
      ? Promise.resolve(cachedManagedYtDlpVersion)
      : activeYtDlpPath
        ? probeCommand(activeYtDlpPath, ["--version"])
        : Promise.resolve(null),
    activeFfmpegPath ? probeCommand(activeFfmpegPath, ["-version"]) : Promise.resolve(null),
  ]);

  return {
    platform: process.platform,
    arch: process.arch,
    musl: isMuslLinux(),
    nodeVersion: process.version,
    nodePath: process.execPath,
    binDir,
    supportedAutoSetup: !targetError,
    targetError,
    ytDlp: {
      installed: Boolean(ytDlpVersion),
      path: activeYtDlpPath || null,
      source: customYtDlp
        ? "custom"
        : managedYtDlp && activeYtDlpPath === managedYtDlp
          ? "managed"
          : activeYtDlpPath
            ? "system"
            : "missing",
      version: ytDlpVersion,
      fresh: isYtDlpVersionFresh(ytDlpVersion),
    },
    ffmpeg: {
      installed: Boolean(ffmpegVersion),
      path: activeFfmpegPath || null,
      ffprobePath: activeFfprobePath || null,
      source: customFfmpegResolved
        ? "custom"
        : managedFfmpeg && activeFfmpegPath === managedFfmpeg
          ? "managed"
          : activeFfmpegPath
            ? "system"
            : "missing",
      version: ffmpegVersion,
    },
  };
}
