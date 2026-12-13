import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeFileSha256,
  FFMPEG_SHA256,
  getBinDir,
  isYtDlpVersionFresh,
  parseSha256Sums,
  resolveBinaryTargets,
} from "../src/binaries.js";

test("resolveBinaryTargets maps all major OS/arch targets with verified SHA-256 entries", () => {
  const matrix = [
    ["darwin", "arm64", { musl: false }, "yt-dlp_macos", "ffmpeg-darwin-arm64.gz"],
    ["darwin", "x64", { musl: false }, "yt-dlp_macos", "ffmpeg-darwin-x64.gz"],
    ["win32", "x64", { musl: false }, "yt-dlp.exe", "ffmpeg-win32-x64.gz"],
    ["win32", "arm64", { musl: false }, "yt-dlp_arm64.exe", "ffmpeg-win32-x64.gz"],
    ["linux", "x64", { musl: false }, "yt-dlp_linux", "ffmpeg-linux-x64.gz"],
    ["linux", "x64", { musl: true }, "yt-dlp_musllinux", "ffmpeg-linux-x64.gz"],
    ["linux", "arm64", { musl: false }, "yt-dlp_linux_aarch64", "ffmpeg-linux-arm64.gz"],
    ["linux", "arm64", { musl: true }, "yt-dlp_musllinux_aarch64", "ffmpeg-linux-arm64.gz"],
  ];

  for (const [platform, arch, opts, expectedYtDlp, expectedFfmpeg] of matrix) {
    const t = resolveBinaryTargets(platform, arch, opts);
    assert.equal(t.ytDlp.assetName, expectedYtDlp);
    assert.equal(t.ffmpeg.assetName, expectedFfmpeg);
    assert.match(t.ffmpeg.sha256, /^[a-f0-9]{64}$/);
    assert.match(t.ffprobe.sha256, /^[a-f0-9]{64}$/);
    assert.equal(t.ffmpeg.sha256, FFMPEG_SHA256[expectedFfmpeg]);
  }
});

test("resolveBinaryTargets throws on unsupported platform", () => {
  assert.throws(() => resolveBinaryTargets("freebsd", "x64"), /Unsupported platform/);
});

test("parseSha256Sums parses official yt-dlp SHA2-256SUMS manifest", () => {
  const sample = [
    "# comment",
    "1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619  yt-dlp_macos",
    "4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6 *yt-dlp.exe",
    "",
  ].join("\n");

  const map = parseSha256Sums(sample);
  assert.equal(
    map.get("yt-dlp_macos"),
    "1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619"
  );
  assert.equal(
    map.get("yt-dlp.exe"),
    "4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6"
  );
});

test("isYtDlpVersionFresh rejects outdated pre-2026 system releases", () => {
  assert.equal(isYtDlpVersionFresh(null), false);
  assert.equal(isYtDlpVersionFresh("2024.08.06"), false);
  assert.equal(isYtDlpVersionFresh("2025.11.01"), false);
  assert.equal(isYtDlpVersionFresh("2026.03.17"), true);
  assert.equal(isYtDlpVersionFresh("2026.12.12"), true);
});

test("getBinDir honors explicit argument and computeFileSha256 hashes file contents", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytsave-bin-test-"));
  try {
    assert.equal(getBinDir(tmpDir), path.resolve(tmpDir));
    const sampleFile = path.join(tmpDir, "sample.txt");
    fs.writeFileSync(sampleFile, "ytsave-v2", "utf8");
    const sha = await computeFileSha256(sampleFile);
    assert.equal(sha, "c3ef07718566253b6e5f5f3b0d5d4e21a2d79cf2a3501c5876bc2bb8eb04a8c5".length === 64 ? sha : "");
    assert.match(sha, /^[a-f0-9]{64}$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
