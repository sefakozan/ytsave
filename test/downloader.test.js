import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildFormatArgs,
  buildYtDlpArgs,
  downloadPlaylist,
  downloadVideo,
  executeYtDlp,
  formatYtDlpError,
  getVideoInfo,
  parsePrintedFileLine,
  parseProgressLine,
  resolveDownloadTempDir,
} from "../src/downloader.js";
import { canDownloadDirectly } from "../src/direct-download.js";
import { parseMediaUrl } from "../src/url.js";
import { PauseController } from "../src/index.js";

// Unit tests use throwaway caches and must not register real user tasks.
process.env.YTSAVE_AUTO_CLEANUP = "0";

test("buildFormatArgs constructs audio and video selectors accurately", () => {
  const mp3Args = buildFormatArgs("mp3", "best");
  assert.deepEqual(mp3Args, [
    "-f",
    "bestaudio/best",
    "-x",
    "--audio-format",
    "mp3",
    "--audio-quality",
    "0",
  ]);

  const mp4Hd = buildFormatArgs("mp4", "1080p");
  assert.ok(mp4Hd.includes("--merge-output-format"));
  assert.ok(mp4Hd.some((a) => a.includes("height<=1080")));

  const mp44k = buildFormatArgs("mp4", "4k");
  assert.ok(mp44k.some((a) => a.includes("height<=2160")));

  // >=1080p MP4 skips redundant direct-stream watch probing and goes straight to yt-dlp
  const parsed = parseMediaUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(canDownloadDirectly(parsed, "mp4", false, { quality: "1080p" }), false);
  assert.equal(canDownloadDirectly(parsed, "mp4", false, { quality: "4k" }), false);
  assert.equal(canDownloadDirectly(parsed, "mp4", false, { quality: "720p" }), true);

  // Bot verification errors display an actionable VPN + --cookies-from-browser hint
  const formatted = formatYtDlpError(
    "[youtube] zBfohEuQsdw: Sign in to confirm you’re not a bot. This helps protect our community.",
    "https://www.youtube.com/watch?v=zBfohEuQsdw",
    "darwin"
  );
  assert.match(formatted, /VPN or Cloudflare WARP/);
  assert.match(formatted, /--cookies-from-browser chrome/);
  assert.doesNotMatch(formatted, /github\.com\/yt-dlp\/yt-dlp\/wiki/);

  // macOS and Windows cookie access errors show OS-specific remediation tips
  const macCookieErr = formatYtDlpError(
    'could not find chrome cookies database in "/Users/test/Library/Application Support/Google/Chrome"',
    undefined,
    "darwin"
  );
  assert.match(macCookieErr, /Full Disk Access/);
  assert.match(macCookieErr, /--cookies cookies\.txt/);

  const winCookieErr = formatYtDlpError(
    "Failed to decrypt with DPAPI",
    undefined,
    "win32"
  );
  assert.match(winCookieErr, /--cookies-from-browser firefox/);
  assert.match(winCookieErr, /--cookies cookies\.txt/);
});

test("buildYtDlpArgs injects resume flags, Node JS runtime, ffmpeg location, output path, and playlist flags", () => {
  const args = buildYtDlpArgs("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
    playlist: false,
    format: "mp4",
    quality: "720p",
    outputDir: "/tmp/videos",
    tempDir: "/tmp/ytsave cache/downloads/example",
    subtitles: "tr,en",
    cookiesFromBrowser: "chrome",
    binaries: {
      nodePath: "/usr/local/bin/node",
      ffmpegLocation: "/opt/ffmpeg/bin",
    },
  });

  assert.ok(args.includes("--ignore-config"));
  assert.ok(args.includes("--continue"));
  assert.ok(args.includes("--part"));

  const jsRuntimeIdx = args.indexOf("--js-runtimes");
  assert.notEqual(jsRuntimeIdx, -1);
  assert.equal(args[jsRuntimeIdx + 1], "node:/usr/local/bin/node");

  const ffmpegIdx = args.indexOf("--ffmpeg-location");
  assert.notEqual(ffmpegIdx, -1);
  assert.equal(args[ffmpegIdx + 1], "/opt/ffmpeg/bin");

  assert.ok(args.includes("--no-playlist"));
  assert.ok(args.includes("-P"));
  assert.equal(args[args.indexOf("-P") + 1], "/tmp/videos");
  assert.equal(args[args.lastIndexOf("-P") + 1], "temp:/tmp/ytsave cache/downloads/example");
  assert.ok(args.includes("--write-subs"));
  assert.equal(args[args.indexOf("--sub-langs") + 1], "tr,en");
  assert.equal(args[args.indexOf("--cookies-from-browser") + 1], "chrome");
  assert.equal(args.at(-2), "--");
  assert.equal(args.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
});

test("parseProgressLine and parsePrintedFileLine parse structured templates cleanly", () => {
  const prog = parseProgressLine(
    "__YTSAVE_PROGRESS__ 45.2%|1048576|2097152|NA|524288|4|Sample Video|1|3"
  );
  assert.deepEqual(prog, {
    phase: "downloading",
    percent: 45.2,
    downloadedBytes: 1048576,
    totalBytes: 2097152,
    speedBytesPerSec: 524288,
    etaSeconds: 4,
    title: "Sample Video",
    playlistIndex: 1,
    playlistCount: 3,
  });

  const post = parseProgressLine("__YTSAVE_POSTPROCESS__started|Merger|Sample Video");
  assert.equal(post.phase, "processing");
  assert.equal(post.postprocessor, "Merger");

  const file = parsePrintedFileLine(
    "__YTSAVE_FILE__/Users/test/Videos/Sample Video.mp4\tdQw4w9WgXcQ\tSample Video\t212\tmp4"
  );
  assert.deepEqual(file, {
    filePath: "/Users/test/Videos/Sample Video.mp4",
    id: "dQw4w9WgXcQ",
    title: "Sample Video",
    duration: 212,
    ext: "mp4",
  });
});

test("downloadVideo, downloadPlaylist, and getVideoInfo work end-to-end across platforms with mock binaries", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-e2e-mock-"));
  const origCwd = process.cwd();

  try {
    const fakeYtDlp = path.join(tmpRoot, "fake-yt-dlp.mjs");
    const fakeFfmpeg = path.join(tmpRoot, "fake-ffmpeg.mjs");
    const binDir = path.join(tmpRoot, "cache-bin");

    fs.writeFileSync(
      fakeYtDlp,
      `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2026.12.12");
  process.exit(0);
}
if (args.includes("--dump-single-json")) {
  console.log(JSON.stringify({
    id: "abc123",
    title: "Mock Video Title",
    uploader: "Mock Channel",
    duration: 95,
    view_count: 4200,
    webpage_url: "https://www.youtube.com/watch?v=abc123",
    formats: [{ height: 720 }, { height: 1080 }]
  }));
  process.exit(0);
}
const pIdx = args.indexOf("-P");
const outDir = pIdx !== -1 ? args[pIdx + 1] : process.cwd();
const tempArg = args[args.lastIndexOf("-P") + 1];
if (!tempArg.startsWith("temp:")) {
  throw new Error("Expected temp: path flag");
}
const tempDir = tempArg.slice(5);
if (path.resolve(tempDir).startsWith(path.resolve(outDir) + path.sep)) {
  throw new Error("Expected temporary directory outside media output directory");
}
const isMp3 = args.includes("mp3");
const ext = isMp3 ? "mp3" : "mp4";
const outFile = path.join(outDir, "Mock Video Title." + ext);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outFile, "mock-media-bytes");

process.stdout.write("__YTSAVE_PROGRESS__ 50.0%|500|1000|NA|1000|1|Mock Video Title|NA|NA\\n");
process.stdout.write("__YTSAVE_POSTPROCESS__started|Merger|Mock Video Title\\n");
process.stdout.write("__YTSAVE_FILE__" + outFile + "\\tabc123\\tMock Video Title\\t95\\t" + ext + "\\n");
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(fakeFfmpeg, `console.log("ffmpeg version 6.1.1");\n`, { mode: 0o755 });

    const workDir = path.join(tmpRoot, "user-workspace");
    fs.mkdirSync(workDir, { recursive: true });
    process.chdir(workDir);

    const progressEvents = [];
    const dlResult = await downloadVideo("https://www.youtube.com/watch?v=abc12345678", {
      format: "mp4",
      output: "./downloads",
      binDir,
      ytDlpPath: fakeYtDlp,
      ffmpegPath: fakeFfmpeg,
      onProgress: (evt) => progressEvents.push(evt),
    });

    const expectedDir = fs.realpathSync(path.join(workDir, "downloads"));
    assert.equal(fs.realpathSync(dlResult.outputDir), expectedDir);
    assert.equal(fs.existsSync(dlResult.filePath), true);
    assert.equal(dlResult.title, "Mock Video Title");
    assert.ok(progressEvents.some((e) => e.phase === "downloading" && e.percent === 50));
    assert.ok(progressEvents.some((e) => e.phase === "processing"));

    const plResult = await downloadPlaylist("https://www.youtube.com/playlist?list=PL999", {
      format: "mp3",
      output: "./music",
      binDir,
      ytDlpPath: fakeYtDlp,
      ffmpegPath: fakeFfmpeg,
    });
    assert.equal(plResult.isPlaylist, true);
    assert.equal(plResult.format, "mp3");
    assert.ok(plResult.filePath.endsWith(".mp3"));

    const info = await getVideoInfo("https://www.youtube.com/watch?v=abc12345678", {
      binDir,
      ytDlpPath: fakeYtDlp,
    });
    assert.equal(info.type, "video");
    assert.equal(info.title, "Mock Video Title");
    assert.deepEqual(info.availableResolutions, ["1080p", "720p"]);
  } finally {
    process.chdir(origCwd);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("cancelling a yt-dlp download and re-running with the same format resumes from cached .part file", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-resume-mock-"));
  try {
    const fakeYtDlp = path.join(tmpRoot, "resumable-yt-dlp.mjs");
    const fakeFfmpeg = path.join(tmpRoot, "fake-ffmpeg.mjs");
    const binDir = path.join(tmpRoot, "cache-bin");
    const outDir = path.join(tmpRoot, "output");
    const logFile = path.join(tmpRoot, "invocations.jsonl");

    // Mock yt-dlp that writes 5 chunks of 200 bytes into tempDir/.part and resumes from existing .part size
    fs.writeFileSync(
      fakeYtDlp,
      `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const outDir = args[args.indexOf("-P") + 1];
const tempDir = args[args.lastIndexOf("-P") + 1].slice(5);
const isMp3 = args.includes("mp3");
const ext = isMp3 ? "mp3" : "mp4";

fs.mkdirSync(tempDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

const partFile = path.join(tempDir, "Resumable." + ext + ".part");
let currentBytes = fs.existsSync(partFile) ? fs.statSync(partFile).size : 0;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ startBytes: currentBytes, ext }) + "\\n");

const firstRun = currentBytes === 0;
const totalBytes = 1000;
const step = 200;

process.on("SIGINT", () => process.exit(130));

while (currentBytes < totalBytes) {
  fs.appendFileSync(partFile, "x".repeat(step));
  currentBytes += step;
  const pct = ((currentBytes / totalBytes) * 100).toFixed(1);
  process.stdout.write("__YTSAVE_PROGRESS__ " + pct + "%|" + currentBytes + "|" + totalBytes + "|NA|1000|1|Resumable|NA|NA\\n");
  // Hold the first transfer at the cancellation point until the OS stops it.
  if (firstRun && currentBytes === 400) {
    await new Promise((resolve) => setTimeout(resolve, 10000));
    process.exit(1);
  }
}

const finalFile = path.join(outDir, "Resumable." + ext);
fs.renameSync(partFile, finalFile);
process.stdout.write("__YTSAVE_FILE__" + finalFile + "\\tvid99999999\\tResumable\\t60\\t" + ext + "\\n");
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(fakeFfmpeg, `console.log("ffmpeg version 6.1.1");\n`, { mode: 0o755 });

    // Run 1: cancel at >= 400 bytes
    const abort = new AbortController();
    await assert.rejects(
      downloadVideo("https://www.youtube.com/watch?v=vid99999999", {
        format: "mp3",
        output: outDir,
        binDir,
        ytDlpPath: fakeYtDlp,
        ffmpegPath: fakeFfmpeg,
        signal: abort.signal,
        onProgress: (evt) => {
          if (evt.downloadedBytes >= 400) {
            abort.abort();
          }
        },
      }),
      { name: "AbortError" }
    );

    // Output directory must not contain incomplete files
    assert.deepEqual(fs.readdirSync(outDir), []);

    // Run 2: same video (via short youtu.be link) and same format ("mp3") -> resumes from >= 400 bytes!
    const res = await downloadVideo("https://youtu.be/vid99999999", {
      format: "mp3",
      output: outDir,
      binDir,
      ytDlpPath: fakeYtDlp,
      ffmpegPath: fakeFfmpeg,
    });

    assert.equal(fs.existsSync(res.filePath), true);
    assert.equal(fs.statSync(res.filePath).size, 1000);

    const invocations = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 2);
    assert.equal(invocations[0].startBytes, 0);
    assert.equal(invocations[1].startBytes, 400);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("late cancellation only preserves a confirmed successful single download", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-late-stop-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, "finish.mjs");
  // A final unterminated progress line is delivered from the close handler.
  // This models cancellation after the child exits, without relying on timers.
  fs.writeFileSync(script, `
    import fs from "node:fs";
    const mode = process.argv[2];
    if (mode !== "missing") fs.writeFileSync(mode + ".mp3", mode === "empty" ? "" : "done");
    if (mode !== "unreported") console.log("__YTSAVE_FILE__" + mode + ".mp3");
    process.stdout.write("__YTSAVE_PROGRESS__ 100%|1000|1000|NA|1000|0|Song|NA|NA");
    if (mode === "failure") process.exitCode = 1;
  `);
  for (const mode of ["success", "missing", "empty", "failure", "playlist", "unreported"]) {
    const controller = new AbortController();
    const run = executeYtDlp(script, [mode], {
      cwd,
      playlist: mode === "playlist",
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });
    if (mode === "success") {
      const { files } = await run;
      assert.equal(files[0].filePath, "success.mp3");
    } else {
      await assert.rejects(run, { name: "AbortError" }, mode);
    }
    assert.equal(controller.signal.aborted, true, mode);
  }
});

test("executeYtDlp supports PauseController across both native POSIX suspend and Windows respawn strategies", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-pause-mock-"));
  try {
    const fakeYtDlp = path.join(tmpRoot, "pausable-yt-dlp.mjs");
    fs.writeFileSync(
      fakeYtDlp,
      `import fs from "node:fs";
import path from "node:path";

const [tempDir, outDir] = process.argv.slice(2);
fs.mkdirSync(tempDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

const partFile = path.join(tempDir, "video.mp4.part");
let bytes = fs.existsSync(partFile) ? fs.statSync(partFile).size : 0;
const total = 800;

process.on("SIGINT", () => process.exit(130));

while (bytes < total) {
  fs.appendFileSync(partFile, "a".repeat(200));
  bytes += 200;
  const pct = ((bytes / total) * 100).toFixed(1);
  process.stdout.write("__YTSAVE_PROGRESS__ " + pct + "%|" + bytes + "|" + total + "|NA|1000|1|Pausable|NA|NA\\n");
  await new Promise((r) => setTimeout(r, 30));
}

const outFile = path.join(outDir, "video.mp4");
fs.renameSync(partFile, outFile);
process.stdout.write("__YTSAVE_FILE__" + outFile + "\\tid1\\tPausable\\t30\\tmp4\\n");
`,
      { mode: 0o755 }
    );

    for (const strategy of ["default", "respawn"]) {
      const tempDir = path.join(tmpRoot, `temp-${strategy}`);
      const outDir = path.join(tmpRoot, `out-${strategy}`);
      const pauseController = new PauseController();
      let pausedOnce = false;
      let resumedOnce = false;
      let bytesWhilePaused = 0;

      const result = await executeYtDlp(fakeYtDlp, [tempDir, outDir], {
        cwd: tmpRoot,
        pauseController,
        suspendStrategy: strategy === "respawn" ? "respawn" : undefined,
        onProgress: (evt) => {
          if (!pausedOnce && evt.downloadedBytes >= 200) {
            pausedOnce = true;
            pauseController.pause();
            bytesWhilePaused = evt.downloadedBytes;
            setTimeout(() => {
              resumedOnce = true;
              pauseController.resume();
            }, 90);
          }
        },
      });

      assert.equal(pausedOnce, true);
      assert.equal(resumedOnce, true);
      assert.ok(bytesWhilePaused >= 200);
      assert.equal(result.files.length, 1);
      assert.equal(fs.statSync(result.files[0].filePath).size, 800);
    }

    // Verify cancelling while paused cleanly rejects with AbortError without hanging and keeps .part resumable
    for (const strategy of ["default", "respawn"]) {
      const tempDir = path.join(tmpRoot, `cancel-paused-temp-${strategy}`);
      const outDir = path.join(tmpRoot, `cancel-paused-out-${strategy}`);
      const pauseController = new PauseController();
      const abortController = new AbortController();

      await assert.rejects(
        executeYtDlp(fakeYtDlp, [tempDir, outDir], {
          cwd: tmpRoot,
          pauseController,
          signal: abortController.signal,
          suspendStrategy: strategy === "respawn" ? "respawn" : undefined,
          onProgress: (evt) => {
            if (evt.downloadedBytes >= 200 && !pauseController.paused) {
              pauseController.pause();
              setTimeout(() => abortController.abort(), 50);
            }
          },
        }),
        { name: "AbortError" }
      );

      const partPath = path.join(tempDir, "video.mp4.part");
      assert.equal(fs.existsSync(partPath), true);
      assert.ok(fs.statSync(partPath).size >= 200 && fs.statSync(partPath).size < 800);

      // Re-run resumes from the preserved .part file and finishes the remaining bytes
      const resumed = await executeYtDlp(fakeYtDlp, [tempDir, outDir], {
        cwd: tmpRoot,
        suspendStrategy: strategy === "respawn" ? "respawn" : undefined,
      });
      assert.equal(resumed.files.length, 1);
      assert.equal(fs.statSync(resumed.files[0].filePath).size, 800);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("MP4 prefers AVC ahead of frame rate while keeping resolution first", () => {
  for (const quality of ["best", "720p", "1080p", "1440p", "4k"]) {
    const args = buildFormatArgs("mp4", quality);
    assert.ok(args.includes("--format-sort-force"));
    assert.equal(args[args.indexOf("--format-sort") + 1], "res,vcodec:h264,lang,acodec:aac");
    assert.equal(args[args.indexOf("--merge-output-format") + 1], "mp4");
  }
  for (const format of ["webm", "mkv", "mp3", "m4a"]) {
    assert.ok(!buildFormatArgs(format).includes("--format-sort"));
  }
});

test("yt-dlp starts fresh after 24h and prunes only inactive download caches", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-expiry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const url = "https://youtu.be/12345678901";
  const binDir = path.join(root, "bin");
  const output = path.join(root, "out");
  const downloads = path.join(binDir, "downloads");
  const tempDir = resolveDownloadTempDir(output, parseMediaUrl(url), false, "mp4", "1080p", { binDir });
  const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const recent = new Date(Date.now() - 23 * 60 * 60 * 1000);
  const seed = (dir, file, when = expired) => {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, file);
    fs.writeFileSync(target, "cached bytes");
    fs.utimesSync(target, when, when);
    fs.utimesSync(dir, expired, expired);
  };
  seed(tempDir, "video.f137.mp4.part");
  seed(tempDir, "video.f137.mp4.ytdl");
  const legacy = path.join(downloads, "a".repeat(64));
  seed(path.join(legacy, "playlist"), "item.part");
  fs.utimesSync(legacy, expired, expired);
  const active = path.join(downloads, "b".repeat(24));
  seed(path.join(active, "playlist"), "item.part", recent);
  fs.utimesSync(active, expired, expired);
  const unrelated = path.join(downloads, "personal");
  seed(unrelated, "leave-me.txt");
  if (process.platform !== "win32") {
    fs.symlinkSync(unrelated, path.join(downloads, "c".repeat(24)), "dir");
  }

  const ytDlpPath = path.join(root, "yt-dlp.mjs");
  fs.writeFileSync(ytDlpPath, `
    import fs from "node:fs";
    import path from "node:path";
    const dir = process.argv[process.argv.lastIndexOf("-P") + 1].slice(5);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.readdirSync(dir).length) throw new Error("stale files passed to yt-dlp");
    fs.writeFileSync("video.mp4", "new bytes");
    console.log("__YTSAVE_FILE__video.mp4\\t12345678901\\tVideo\\t10\\tmp4");
  `);
  await downloadVideo(url, { output, binDir, quality: "1080p", ytDlpPath, ffmpegPath: process.execPath });
  assert.equal(fs.readFileSync(path.join(output, "video.mp4"), "utf8"), "new bytes");
  assert.equal(fs.existsSync(tempDir), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(path.join(active, "playlist", "item.part")), true);
  assert.equal(fs.existsSync(path.join(unrelated, "leave-me.txt")), true);
});
