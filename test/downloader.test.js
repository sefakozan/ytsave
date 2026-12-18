import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildFormatArgs,
  buildYtDlpArgs,
  downloadPlaylist,
  downloadVideo,
  getVideoInfo,
  parsePrintedFileLine,
  parseProgressLine,
} from "../src/downloader.js";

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
});

test("buildYtDlpArgs injects Node JS runtime, ffmpeg location, output path, and playlist flags", () => {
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

test("downloadVideo, downloadPlaylist, and getVideoInfo work end-to-end with mock binaries and relative output paths", async () => {
  if (process.platform === "win32") return;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-e2e-mock-"));
  const origCwd = process.cwd();

  try {
    const fakeYtDlp = path.join(tmpRoot, "fake-yt-dlp.mjs");
    const fakeFfmpeg = path.join(tmpRoot, "ffmpeg");

    fs.writeFileSync(
      fakeYtDlp,
      `#!/usr/bin/env node
import fs from "node:fs";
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
const tempPath = args[args.lastIndexOf("-P") + 1];
if (!tempPath.startsWith("temp:") || path.relative(outDir, tempPath.slice(5)).split(path.sep)[0] !== "..") {
  throw new Error("Expected a temporary directory outside the media output directory");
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

    fs.writeFileSync(fakeFfmpeg, "#!/bin/sh\necho 'ffmpeg version 6.1.1'\n", { mode: 0o755 });

    const workDir = path.join(tmpRoot, "user-workspace");
    fs.mkdirSync(workDir, { recursive: true });
    process.chdir(workDir);

    const progressEvents = [];
    const dlResult = await downloadVideo("https://www.youtube.com/watch?v=abc123", {
      format: "mp4",
      output: "./downloads",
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
      ytDlpPath: fakeYtDlp,
      ffmpegPath: fakeFfmpeg,
    });
    assert.equal(plResult.isPlaylist, true);
    assert.equal(plResult.format, "mp3");
    assert.ok(plResult.filePath.endsWith(".mp3"));

    const info = await getVideoInfo("https://www.youtube.com/watch?v=abc123", {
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
