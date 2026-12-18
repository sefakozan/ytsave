import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { download, downloadVideo } from "../src/index.js";
import { resolveBinaryTargets } from "../src/binaries.js";
import { selectDirectStream } from "../src/direct-download.js";

const id = "dQw4w9WgXcQ";
const url = `https://youtu.be/${id}`;
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const video = {
  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
  height: 360,
  fps: 30,
  audioQuality: "AUDIO_QUALITY_LOW",
  url: "https://test.googlevideo.com/video",
  contentLength: String(mp4.length),
};
const audio = {
  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
  bitrate: 128000,
  url: "https://test.googlevideo.com/audio",
};
const player = {
  playabilityStatus: { status: "OK" },
  videoDetails: { videoId: id, title: 'A {title} / "clip"', lengthSeconds: "95" },
  streamingData: { formats: [video], adaptiveFormats: [audio] },
};

async function setup(t, mediaResponse) {
  const originalFetch = globalThis.fetch;
  const output = await fsp.mkdtemp(path.join(os.tmpdir(), "ytsave-js-"));
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await fsp.rm(output, { recursive: true, force: true });
  });
  const requests = [];
  globalThis.fetch = async (request) => {
    requests.push(request.hostname);
    if (request.hostname === "www.youtube.com") {
      return new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`);
    }
    assert.equal(request.hostname, "test.googlevideo.com");
    return mediaResponse?.() ?? new Response(mp4, {
      headers: { "content-type": "video/mp4", "content-length": String(mp4.length) },
    });
  };
  return { output, requests };
}

test("selects matching ready streams without lowering the requested quality", () => {
  const adaptive = { ...video, height: 1080, audioQuality: undefined };
  const data = { formats: [video], adaptiveFormats: [audio, adaptive] };
  assert.equal(selectDirectStream(data, "mp4", "best"), null);
  assert.equal(selectDirectStream(data, "mp4", "360p", 360), video);
  assert.equal(selectDirectStream(data, "m4a", "best"), audio);
  assert.equal(selectDirectStream(data, "m4a", "128k"), null);
  assert.equal(selectDirectStream({
    formats: [{ ...video, url: "https://googlevideo.com.example.org/video" }],
  }, "mp4", "best"), null);
});

test("downloads MP4 and M4A through the public API without provisioning binaries", async (t) => {
  const { output, requests } = await setup(t);
  const binDir = path.join(output, "binaries");
  const events = [];
  const mp4Result = await downloadVideo(url, {
    output, binDir, onProgress: (event) => events.push(event),
    onSetupProgress: () => assert.fail("Unexpected binary setup"),
  });
  const m4aResult = await download(url, { output, binDir, format: "m4a" });

  assert.deepEqual(requests, ["www.youtube.com", "test.googlevideo.com", "www.youtube.com", "test.googlevideo.com"]);
  assert.equal(mp4Result.title, player.videoDetails.title);
  assert.equal(mp4Result.files[0].duration, 95);
  assert.equal(path.basename(mp4Result.filePath), "A {title} _ _clip_.mp4");
  assert.equal(events.at(-1).percent, 100);
  assert.deepEqual(await fsp.readFile(mp4Result.filePath), mp4);
  assert.deepEqual(await fsp.readFile(m4aResult.filePath), mp4);
  assert.deepEqual((await fsp.readdir(output)).sort(), ["A {title} _ _clip_.m4a", "A {title} _ _clip_.mp4"]);
});

test("cancellation and progress callback errors clean up partial downloads", async (t) => {
  const { output } = await setup(t);
  const abort = new AbortController();
  await assert.rejects(downloadVideo(url, {
    output,
    signal: abort.signal,
    onProgress: () => abort.abort(),
  }), { name: "AbortError" });
  await assert.rejects(downloadVideo(url, {
    output,
    onProgress: () => { throw new Error("callback failed"); },
  }), /callback failed/);
  assert.deepEqual(await fsp.readdir(output), []);
});

test("uses managed binaries after a YouTube block and goes straight to the binary path for MP3", {
  skip: process.platform === "win32",
}, async (t) => {
  const { output, requests } = await setup(t, () => new Response(null, { status: 403 }));
  const binDir = path.join(output, "bin");
  await fsp.mkdir(binDir);
  const { ytDlp, ffmpeg, ffprobe } = resolveBinaryTargets();
  const padding = "#" + " ".repeat(65536);
  const mock = `#!/bin/sh
ext=mp4
for arg in "$@"; do
  if [ "$arg" = mp3 ]; then ext=mp3; fi
done
file="$PWD/mock.$ext"
printf 'mock data' > "$file"
printf '__YTSAVE_FILE__%s\\t%s\\tMock\\t95\\t%s\\n' "$file" "${id}" "$ext"
`;
  await Promise.all([
    fsp.writeFile(path.join(binDir, ytDlp.binaryName), mock + padding, { mode: 0o755 }),
    ...[ffmpeg, ffprobe].map(({ binaryName }) =>
      fsp.writeFile(path.join(binDir, binaryName), "#!/bin/sh\nexit 0\n" + padding, { mode: 0o755 })),
  ]);

  const fallback = await downloadVideo(url, { output, binDir });
  assert.equal(path.basename(fallback.filePath), "mock.mp4");
  assert.deepEqual(requests, ["www.youtube.com", "test.googlevideo.com"]);
  assert.ok((await fsp.readdir(output)).every((name) => !name.startsWith(".ytsave-")));

  requests.length = 0;
  const converted = await downloadVideo(url, { output, binDir, format: "mp3" });
  assert.equal(path.basename(converted.filePath), "mock.mp3");
  assert.deepEqual(requests, []);
});
