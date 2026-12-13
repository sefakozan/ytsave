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
