import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveBinaryTargets } from "../src/binaries.js";
import { selectDirectStream } from "../src/direct-download.js";
import { download, downloadVideo, PauseController } from "../src/index.js";

// Unit tests use throwaway caches and must not register real user tasks.
process.env.YTSAVE_AUTO_CLEANUP = "0";

const id = "dQw4w9WgXcQ";
const url = `https://youtu.be/${id}`;
const mp4Header = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const mp4Payload = Buffer.concat([mp4Header, Buffer.alloc(96, 0xab)]);

const video = {
  itag: 18,
  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
  height: 360,
  fps: 30,
  audioQuality: "AUDIO_QUALITY_LOW",
  url: "https://test.googlevideo.com/video",
  contentLength: String(mp4Payload.length),
};
const audio = {
  itag: 140,
  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
  bitrate: 128000,
  url: "https://test.googlevideo.com/audio",
  contentLength: String(mp4Payload.length),
};
const player = {
  playabilityStatus: { status: "OK" },
  videoDetails: { videoId: id, title: 'A {title} / "clip"', lengthSeconds: "95" },
  streamingData: { formats: [video], adaptiveFormats: [audio] },
};

async function setup(t, mediaResponse) {
  const originalFetch = globalThis.fetch;
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "ytsave-js-"));
  const output = path.join(root, "out");
  const binDir = path.join(root, "cache");
  await fsp.mkdir(output, { recursive: true });

  t.after(async () => {
    globalThis.fetch = originalFetch;
    await fsp.rm(root, { recursive: true, force: true });
  });

  const requests = [];
  globalThis.fetch = async (request, init = {}) => {
    requests.push({ hostname: request.hostname, headers: init.headers || null });
    if (request.hostname === "www.youtube.com") {
      return new Response(
        `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`
      );
    }
    assert.equal(request.hostname, "test.googlevideo.com");
    if (mediaResponse) {
      return mediaResponse(init);
    }
    return new Response(mp4Payload, {
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4Payload.length),
      },
    });
  };
  return { output, binDir, requests };
}

test("selects matching ready streams without lowering the requested quality", () => {
  const adaptive = { ...video, height: 1080, audioQuality: undefined };
  const data = { formats: [video], adaptiveFormats: [audio, adaptive] };
  assert.equal(selectDirectStream(data, "mp4", "best"), null);
  assert.equal(selectDirectStream(data, "mp4", "360p", 360), video);
  assert.equal(selectDirectStream(data, "m4a", "best"), audio);
  assert.equal(selectDirectStream(data, "m4a", "128k"), null);
  assert.equal(
    selectDirectStream(
      {
        formats: [{ ...video, url: "https://googlevideo.com.example.org/video" }],
      },
      "mp4",
      "best"
    ),
    null
  );
});

test("downloads MP4 and M4A through the public API without provisioning binaries", async (t) => {
  const { output, binDir, requests } = await setup(t);
  const events = [];
  const mp4Result = await downloadVideo(url, {
    output,
    binDir,
    onProgress: (event) => events.push(event),
    onSetupProgress: () => assert.fail("Unexpected binary setup"),
  });
  const m4aResult = await download(url, { output, binDir, format: "m4a" });

  assert.deepEqual(
    requests.map((r) => r.hostname),
    ["www.youtube.com", "test.googlevideo.com", "www.youtube.com", "test.googlevideo.com"]
  );
  assert.equal(mp4Result.title, player.videoDetails.title);
  assert.equal(mp4Result.files[0].duration, 95);
  assert.equal(path.basename(mp4Result.filePath), "A {title} _ _clip_.mp4");
  assert.equal(events.at(-1).percent, 100);
  assert.deepEqual(await fsp.readFile(mp4Result.filePath), mp4Payload);
  assert.deepEqual(await fsp.readFile(m4aResult.filePath), mp4Payload);
  assert.deepEqual((await fsp.readdir(output)).sort(), [
    "A {title} _ _clip_.m4a",
    "A {title} _ _clip_.mp4",
  ]);
});

test("cancellation keeps output clean and re-downloading with same format resumes via HTTP Range", async (t) => {
  const splitAt = 48;
  const firstHalf = mp4Payload.subarray(0, splitAt);
  const secondHalf = mp4Payload.subarray(splitAt);
  let rangeHeadersSeen = [];

  const { output, binDir } = await setup(t, (init) => {
    const range = init?.headers?.Range;
    if (range) {
      rangeHeadersSeen.push(range);
      assert.equal(range, `bytes=${splitAt}-`);
      return new Response(secondHalf, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(secondHalf.length),
          "content-range": `bytes ${splitAt}-${mp4Payload.length - 1}/${mp4Payload.length}`,
        },
      });
    }

    let chunkIndex = 0;
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 8));
        if (chunkIndex === 0) {
          chunkIndex++;
          controller.enqueue(firstHalf);
        } else if (chunkIndex === 1) {
          chunkIndex++;
          controller.enqueue(secondHalf);
        } else {
          controller.close();
        }
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4Payload.length),
      },
    });
  });

  // 1. Start download and cancel right after first chunk is written
  const abort = new AbortController();
  await assert.rejects(
    downloadVideo(url, {
      output,
      binDir,
      signal: abort.signal,
      onProgress: (evt) => {
        if (evt.downloadedBytes >= splitAt) {
          abort.abort();
        }
      },
    }),
    { name: "AbortError" }
  );

  // Output folder stays completely clean on cancel
  assert.deepEqual(await fsp.readdir(output), []);

  // 2. Re-run with equivalent YouTube watch URL & same format -> resumes from splitAt!
  const resumedEvents = [];
  const res = await downloadVideo(`https://www.youtube.com/watch?v=${id}&si=share123`, {
    output,
    binDir,
    format: "mp4",
    onProgress: (evt) => resumedEvents.push(evt),
  });

  assert.deepEqual(rangeHeadersSeen, [`bytes=${splitAt}-`]);
  assert.deepEqual(await fsp.readFile(res.filePath), mp4Payload);
  assert.equal(resumedEvents.at(-1).percent, 100);
});

test("PauseController pauses and resumes active direct stream downloads", async (t) => {
  const chunk1 = mp4Payload.subarray(0, 40);
  const chunk2 = mp4Payload.subarray(40, 80);
  const chunk3 = mp4Payload.subarray(80);

  const { output, binDir } = await setup(t, () => {
    let idx = 0;
    const parts = [chunk1, chunk2, chunk3];
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 8));
        if (idx < parts.length) {
          controller.enqueue(parts[idx++]);
        } else {
          controller.close();
        }
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4Payload.length),
      },
    });
  });

  const pauseController = new PauseController();
  let pausedAtBytes = null;
  let resumed = false;

  const res = await downloadVideo(url, {
    output,
    binDir,
    pauseController,
    onProgress: (evt) => {
      if (!resumed && evt.downloadedBytes === chunk1.length) {
        pauseController.pause();
        pausedAtBytes = evt.downloadedBytes;
        setTimeout(() => {
          resumed = true;
          pauseController.resume();
        }, 40);
      }
    },
  });

  assert.equal(pausedAtBytes, chunk1.length);
  assert.equal(resumed, true);
  assert.deepEqual(await fsp.readFile(res.filePath), mp4Payload);
});

test("progress callback errors reject cleanly without leaving files in output", async (t) => {
  const { output, binDir } = await setup(t);
  await assert.rejects(
    downloadVideo(url, {
      output,
      binDir,
      onProgress: () => {
        throw new Error("callback failed");
      },
    }),
    /callback failed/
  );
  assert.deepEqual(await fsp.readdir(output), []);
});

test(
  "uses managed binaries after a YouTube block and goes straight to the binary path for MP3",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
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
        fsp.writeFile(path.join(binDir, binaryName), "#!/bin/sh\nexit 0\n" + padding, {
          mode: 0o755,
        })
      ),
    ]);

    const fallback = await downloadVideo(url, { output, binDir });
    assert.equal(path.basename(fallback.filePath), "mock.mp4");
    assert.deepEqual(
      requests.map((r) => r.hostname),
      ["www.youtube.com", "test.googlevideo.com"]
    );
    assert.ok((await fsp.readdir(output)).every((name) => !name.startsWith(".ytsave-")));

    requests.length = 0;
    const converted = await downloadVideo(url, { output, binDir, format: "mp3" });
    assert.equal(path.basename(converted.filePath), "mock.mp3");
    assert.deepEqual(requests, []);
  }
);

test("direct MP4 chooses AVC/AAC at equal resolution or defers to yt-dlp", () => {
  for (const codec of ["vp09.00.50.08", "av01.0.08M.08", "avc1.640028, opus"]) {
    const unsupported = {
      ...video,
      fps: 60,
      mimeType: `video/mp4; codecs="${codec}"`,
    };
    assert.equal(selectDirectStream({ formats: [unsupported] }, "mp4", "best"), null);
    const data = { formats: [unsupported, video] };
    assert.equal(selectDirectStream(data, "mp4", "best"), video);
    unsupported.height = 1080;
    assert.equal(selectDirectStream(data, "mp4", "best"), null);
  }
});

test("after 24h direct downloads discard the partial and its metadata before requesting bytes", async (t) => {
  const { output, binDir, requests } = await setup(t);
  const stop = new AbortController();
  await assert.rejects(downloadVideo(url, {
    output,
    binDir,
    signal: stop.signal,
    onProgress: () => stop.abort(),
  }), { name: "AbortError" });

  const root = path.join(binDir, "downloads");
  const [key] = await fsp.readdir(root);
  const dir = path.join(root, key);
  assert.deepEqual((await fsp.readdir(dir)).sort(), ["direct.json", "direct.part"]);
  await fsp.truncate(path.join(dir, "direct.part"), 48);
  const expired = new Date(Date.now() - 24 * 60 * 60 * 1000);
  for (const item of ["direct.part", "direct.json", ""]) {
    await fsp.utimes(path.join(dir, item), expired, expired);
  }

  const result = await downloadVideo(url, { output, binDir });
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).headers, null);
  assert.deepEqual(await fsp.readFile(result.filePath), mp4Payload);
  assert.deepEqual(await fsp.readdir(root), []);
});
