import test from "node:test";
import assert from "node:assert/strict";
import { parseMediaUrl } from "../src/url.js";

test("parseMediaUrl handles standard single video URLs", () => {
  const res = parseMediaUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(res.isYouTube, true);
  assert.equal(res.videoId, "dQw4w9WgXcQ");
  assert.equal(res.playlistId, null);
  assert.equal(res.hasListParam, false);
  assert.equal(res.isPurePlaylist, false);
});

test("parseMediaUrl treats watch?v=...&list=... as single video with playlist context", () => {
  const res = parseMediaUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ");
  assert.equal(res.videoId, "dQw4w9WgXcQ");
  assert.equal(res.playlistId, "RDdQw4w9WgXcQ");
  assert.equal(res.hasListParam, true);
  assert.equal(res.isPurePlaylist, false);
});

test("parseMediaUrl detects pure playlist URLs", () => {
  const res = parseMediaUrl("https://www.youtube.com/playlist?list=PL123456789");
  assert.equal(res.videoId, null);
  assert.equal(res.playlistId, "PL123456789");
  assert.equal(res.hasListParam, true);
  assert.equal(res.isPurePlaylist, true);
});

test("parseMediaUrl normalizes bare youtube.com and youtu.be domains", () => {
  const shortRes = parseMediaUrl("youtu.be/dQw4w9WgXcQ");
  assert.equal(shortRes.url, "https://youtu.be/dQw4w9WgXcQ");
  assert.equal(shortRes.videoId, "dQw4w9WgXcQ");
  assert.equal(shortRes.isPurePlaylist, false);

  const shortsRes = parseMediaUrl("youtube.com/shorts/abc123XYZ");
  assert.equal(shortsRes.url, "https://youtube.com/shorts/abc123XYZ");
  assert.equal(shortsRes.videoId, "abc123XYZ");
});

test("parseMediaUrl rejects invalid, empty, or unsafe inputs", () => {
  assert.throws(() => parseMediaUrl(""), /empty/i);
  assert.throws(() => parseMediaUrl("   "), /empty/i);
  assert.throws(() => parseMediaUrl("--exec=rm"), /Invalid URL/i);
  assert.throws(() => parseMediaUrl("file:///etc/passwd"), /Unsupported URL protocol/i);
  assert.throws(() => parseMediaUrl("not-a-valid-url"), /Invalid URL/i);
});
