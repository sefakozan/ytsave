import { ProgressReporter } from "../src/cli-ui.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCliArgs } from "../bin/ytsave.js";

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

  const doc = spawnSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8" });
  assert.equal(doc.status, 0);
  assert.match(doc.stdout, /ytsave environment diagnostics/);
});

test("TTY progress displays playlist position and fractional blocks at narrow widths", (t) => {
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
    phase: "downloading", percent: 51, title: "\x1b[31mSame title\x1b[0m",
    playlistIndex: 1, playlistCount: 2, downloadedBytes: 1024,
    totalBytes: 2048, speedBytesPerSec: 1024, etaSeconds: 1,
  };
  reporter.onDownloadProgress(progress);
  reporter.onDownloadProgress({ ...progress, playlistIndex: 2 });
  reporter.onDownloadProgress({ ...progress, phase: "processing", playlistIndex: null });
  reporter.done();
  assert.match(output.join(""), /\[1\/2\] Same title/);
  assert.match(output.join(""), /\[2\/2\] Same title/);
  assert.match(output.join(""), /█+[▏▎▍▌▋▊▉]░+\s+51%/);
  assert.match(output.join(""), /Preparing output/);
  const cancelKey = process.platform === "darwin" ? "Control+C" : "Ctrl+C";
  assert.ok(output.some((line) => line.includes(`\n\r\x1b[2K\n\r\x1b[2K${cancelKey} to cancel`)));
  assert.equal(output.at(-1), "\r\x1b[2K\x1b[2A\r\x1b[2K");
  output.length = 0;
  stream.columns = 12;
  reporter.onDownloadProgress(progress);
  assert.ok(output.some((line) => line.includes("51%")));
  assert.ok(output.every((line) => !line.includes("to cancel")));
  reporter.done();
  assert.equal(output.at(-1), "\r\x1b[2K");
});
