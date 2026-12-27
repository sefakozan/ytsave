import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseCliArgs } from "../bin/ytsave.js";
import { attachDownloadKeyControls, ProgressReporter } from "../src/cli-ui.js";
import { PauseController } from "../src/index.js";

// Unit tests use throwaway caches and must not register real user tasks.
process.env.YTSAVE_AUTO_CLEANUP = "0";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, "..", "bin", "ytsave.js");
const pkgVersion = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")
).version;

test("parseCliArgs maintains full backward compatibility with v1.x CLI invocations", () => {
  const parsed = parseCliArgs([
    "node",
    "ytsave",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "--format",
    "mp3",
    "--output",
    "./music",
  ]);

  assert.equal(parsed.command, "download");
  assert.equal(parsed.url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(parsed.format, "mp3");
  assert.equal(parsed.output, "./music");
});

test("parseCliArgs enters wizard mode when invoked with zero arguments", () => {
  const parsed = parseCliArgs(["node", "ytsave"]);
  assert.equal(parsed.command, "wizard");
});

test("parseCliArgs supports short flags, --key=value syntax, and subcommands", () => {
  const parsed = parseCliArgs([
    "node",
    "ytsave",
    "-f",
    "m4a",
    "--quality=1080p",
    "-o",
    "./out",
    "--subtitles",
    "tr,en",
    "--no-playlist",
    "https://youtu.be/dQw4w9WgXcQ",
  ]);

  assert.equal(parsed.format, "m4a");
  assert.equal(parsed.quality, "1080p");
  assert.equal(parsed.output, "./out");
  assert.equal(parsed.subtitles, "tr,en");
  assert.equal(parsed.playlist, false);
  assert.equal(parsed.url, "https://youtu.be/dQw4w9WgXcQ");

  const infoCmd = parseCliArgs(["node", "ytsave", "info", "https://youtu.be/abc", "--json"]);
  assert.equal(infoCmd.command, "info");
  assert.equal(infoCmd.url, "https://youtu.be/abc");
  assert.equal(infoCmd.json, true);
});

test("parseCliArgs rejects unknown flags and invalid formats", () => {
  assert.throws(() => parseCliArgs(["node", "ytsave", "--unknown-flag"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["node", "ytsave", "--format", "avi"]), /Unsupported --format/);
});

test("CLI executable responds to --version, --help, and doctor cleanly", () => {
  const ver = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), pkgVersion);

  const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /Space\s+Pause or resume/);

  const doc = spawnSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8" });
  assert.equal(doc.status, 0);
  assert.match(doc.stdout, /ytsave environment diagnostics/);
});

test("TTY progress displays Space pause/resume hint above cancel hint and updates on pause", (t) => {
  const previousTerm = process.env.TERM;
  process.env.TERM = "xterm-256color";
  t.after(() => {
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
  });

  const output = [];
  const stream = { isTTY: true, columns: 39, write: (text) => output.push(text) };
  const reporter = new ProgressReporter({ stream, showCancelHint: true });
  const progress = {
    phase: "downloading",
    percent: 51,
    title: "\x1b[31mSame title\x1b[0m",
    playlistIndex: 1,
    playlistCount: 2,
    downloadedBytes: 1024,
    totalBytes: 2048,
    speedBytesPerSec: 1024,
    etaSeconds: 1,
  };

  reporter.onDownloadProgress(progress);
  reporter.onDownloadProgress({ ...progress, playlistIndex: 2 });

  const cancelKey = process.platform === "darwin" ? "Control+C" : "Ctrl+C";
  const combined = output.join("");
  assert.match(combined, /\[1\/2\] Same title/);
  assert.match(combined, /\[2\/2\] Same title/);
  assert.match(combined, /█+[▏▎▍▌▋▊▉]░+\s+51%/);

  // Verify Space pause/resume hint appears directly above Control+C / Ctrl+C to cancel
  assert.ok(
    output.some((line) =>
      line.includes(
        `\r\n\r\nSpace to pause/resume\r\n${cancelKey} to cancel`
      )
    )
  );

  // Pause and verify status + updated Space hint
  output.length = 0;
  reporter.setPaused(true);
  assert.match(output.join(""), /Paused/);
  assert.ok(
    output.some((line) =>
      line.includes(`\r\n\r\nSpace to resume\r\n${cancelKey} to cancel`)
    )
  );

  // Resume and transition to processing
  output.length = 0;
  reporter.setPaused(false);
  reporter.onDownloadProgress({ ...progress, phase: "processing", playlistIndex: null });
  assert.match(output.join(""), /Preparing output/);

  reporter.done();
  assert.equal(output.at(-1), "\r\x1b[4A\x1b[J");

  // Narrow width hides hints cleanly without wrapping
  output.length = 0;
  stream.columns = 12;
  reporter.onDownloadProgress(progress);
  assert.ok(output.some((line) => line.includes("51%")));
  assert.ok(output.every((line) => !line.includes("to cancel") && !line.includes("Space to")));
  reporter.done();
  assert.equal(output.at(-1), "\r\x1b[1A\x1b[J");
});

test("resizing keeps the original command and title above one inline progress bar", (t) => {
  const previous = process.env.TERM;
  process.env.TERM = "xterm";
  t.after(() => {
    if (previous === undefined) delete process.env.TERM;
    else process.env.TERM = previous;
  });
  const writes = [];
  const stream = Object.assign(new EventEmitter(), {
    isTTY: true, columns: 110, rows: 12, write: (text) => writes.push(text),
  });
  const reporter = new ProgressReporter({ stream, showCancelHint: true });
  const title = "🔥 Cozy Fireplace ".repeat(6).trim();
  reporter.onDownloadProgress({ phase: "downloading", title, percent: 91 });
  assert.ok(writes[0].includes(title));
  assert.ok(writes[1].includes("91%"));
  for (const paused of [false, true]) {
    reporter.setPaused(paused);
    for (const [columns, rows] of [[74, 11], [180, 44], [39, 4], [90, 12]]) {
      Object.assign(stream, { columns, rows });
      const before = writes.length;
      stream.emit("resize");
      if (rows === 4) {
        // The bar is outside the visible area. Do not print another one.
        assert.equal(writes.length, before);
        continue;
      }
      assert.equal(writes.length, before + 1);
      const frame = writes.at(-1);
      assert.match(frame, /^\r\x1b\[\d+A\x1b\[J/);
      assert.ok(!frame.includes(title));
      assert.equal(frame.match(/91%/g)?.length, 1);
      assert.ok(frame.includes("24h"));
      assert.equal(frame.includes("Paused"), paused);
    }
  }
  reporter.done();
  reporter.done();
  assert.equal(stream.listenerCount("resize"), 0);
  assert.doesNotMatch(writes.join(""), /\x1b\[(?:\?1049|H|2J)/);
  assert.equal(writes.at(-1), "\r\x1b[5A\x1b[J");
});

test("inline redraw accounts for wrapped progress rows without erasing the title", () => {
  const stream = Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 12 });
  const writes = [];
  stream.write = text => writes.push(text);
  const reporter = new ProgressReporter({ stream, showCancelHint: true });
  reporter.isTTY = true;
  reporter.onDownloadProgress({
    phase: "downloading", title: "Example", percent: 88,
    downloadedBytes: 25000000000, totalBytes: 28000000000, speedBytesPerSec: 2400000, etaSeconds: 1600,
  });
  stream.columns = 50;
  stream.emit("resize");
  // Two rows of progress, one blank, two controls and a two-row resume message.
  assert.ok(writes.at(-1).startsWith("\r\x1b[7A\x1b[J"));
  stream.rows = 3;
  stream.emit("resize");
  const count = writes.length;
  reporter.onDownloadProgress({ phase: "processing", title: "Example" });
  assert.equal(writes.length, count);
  stream.rows = 12;
  stream.emit("resize");
  assert.match(writes.at(-1), /Preparing output/);
  reporter.done();
  assert.equal(writes.filter(line => line.includes("Example")).length, 1);
});

test("attachDownloadKeyControls toggles PauseController on Space and cancels on Ctrl+C", () => {
  class MockTtyInput extends EventEmitter {
    isTTY = true;
    isRaw = false;
    paused = false;
    setRawMode(mode) {
      this.isRaw = Boolean(mode);
    }
    resume() {
      this.paused = false;
    }
    pause() {
      this.paused = true;
    }
  }

  const input = new MockTtyInput();
  const pauseController = new PauseController();
  let cancelled = false;

  const controls = attachDownloadKeyControls({
    input,
    pauseController,
    onCancel: () => {
      cancelled = true;
    },
  });

  assert.equal(controls.attached, true);
  assert.equal(input.isRaw, true);
  assert.equal(pauseController.paused, false);

  // Press Space -> paused
  input.emit("keypress", " ", { name: "space" });
  assert.equal(pauseController.paused, true);

  // Press Space again -> resumed
  input.emit("keypress", " ", { name: "space" });
  assert.equal(pauseController.paused, false);

  // Press Ctrl+C -> cancels and restores terminal state
  input.emit("keypress", "\x03", { name: "c", ctrl: true });
  assert.equal(cancelled, true);
  assert.equal(input.isRaw, false);
  assert.equal(input.paused, true);
});

test("terminal hangup stops detached yt-dlp and a new CLI process resumes the same MP4", {
  skip: process.platform === "win32",
  timeout: 15000,
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-hangup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mock = path.join(root, "yt-dlp.mjs");
  fs.writeFileSync(mock, `
    import fs from "node:fs";
    import path from "node:path";
    const dir = process.argv[process.argv.lastIndexOf("-P") + 1].slice(5);
    fs.mkdirSync(dir, { recursive: true });
    const part = path.join(dir, "clip.f137.mp4.part");
    if (!fs.existsSync(part)) {
      process.on("SIGINT", () => {
        fs.appendFileSync(part, "-flushed");
        process.exit(130);
      });
      fs.writeFileSync(part, "start");
      setTimeout(() => process.exit(1), 8000);
      process.kill(process.ppid, "SIGHUP");
    } else {
      fs.appendFileSync(part, "-end");
      fs.renameSync(part, "clip.mp4");
      console.log("__YTSAVE_FILE__clip.mp4\\t12345678901\\tclip\\t3\\tmp4\\tvp09.00.50.08");
    }
  `);
  const args = [cliPath, "https://youtu.be/12345678901", "-q", "1080p"];
  const options = {
    cwd: root,
    env: {
      ...process.env,
      YTSAVE_BIN_DIR: path.join(root, "cache"),
      YTSAVE_YTDLP_PATH: mock,
      YTSAVE_FFMPEG_PATH: process.execPath,
    },
  };
  const child = spawn(process.execPath, args, options);
  assert.deepEqual(await once(child, "close"), [130, null]);
  assert.equal(fs.existsSync(path.join(root, "clip.mp4")), false);
  const resumed = spawnSync(process.execPath, args, { ...options, encoding: "utf8" });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(fs.readFileSync(path.join(root, "clip.mp4"), "utf8"), "start-flushed-end");
  assert.match(resumed.stderr, /VP9.*VLC/);
});

test("the 24h resume hint fits the terminal and is only shown during downloads", (t) => {
  const oldTerm = process.env.TERM;
  process.env.TERM = "xterm";
  t.after(() => {
    if (oldTerm === undefined) delete process.env.TERM;
    else process.env.TERM = oldTerm;
  });
  const writes = [];
  const stream = { isTTY: true, columns: 80, write: (line) => writes.push(line) };
  const reporter = new ProgressReporter({ stream, showCancelHint: true });
  reporter.onSetupProgress({ binary: "yt-dlp", percent: 20, downloadedBytes: 10, totalBytes: 50 });
  assert.doesNotMatch(writes.join(""), /24h/);
  reporter.onDownloadProgress({ phase: "downloading", percent: 10, title: "Example" });
  assert.match(writes.at(-1), /If you cancel or close the terminal, resume within 24h with the same settings\./);
  for (const width of [80, 50, 39]) {
    stream.columns = width;
    reporter.setPaused(!reporter.paused);
    const hints = reporter.getHintLines(width - 1);
    assert.ok(hints.every((line) => line.length < width));
    assert.match(hints.join(" "), /same settings/i);
    assert.match(writes.at(-1), /within 24h/);
  }
  reporter.onDownloadProgress({ phase: "processing" });
  assert.doesNotMatch(writes.at(-1), /24h/);
  reporter.done();
});

test("cleanup commands persist consent between processes and reject ambiguous actions", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-cleanup-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
    YTSAVE_BIN_DIR: path.join(home, "cache") };
  delete env.YTSAVE_AUTO_CLEANUP;
  const run = (...args) => {
    const res = spawnSync(process.execPath, [cliPath, "cleanup", ...args], { env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  assert.match(run(), /disabled/);
  assert.match(run("--now"), /Removed 0/);
  assert.match(run("--enable"), /enabled/);
  assert.match(run("--status"), /enabled.*Waiting/);
  assert.match(run("--disable"), /disabled/);
  assert.match(run("--disable"), /disabled/);
  assert.match(run("--status"), /disabled/);
  assert.throws(() => parseCliArgs(["node", "ytsave", "cleanup", "--enable", "--now"]), /Usage/);
  assert.throws(() => parseCliArgs(["node", "ytsave", "--enable"]), /Unknown option/);
});
