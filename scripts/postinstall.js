#!/usr/bin/env node
/**
 * Non-blocking postinstall hook.
 * Pre-provisions standalone `yt-dlp` and `ffmpeg` binaries when missing so the very first
 * `ytsave` command starts instantaneously. Never fails `npm install` on offline/restricted hosts
 * because `ytsave` also provisions binaries lazily on first run.
 */
import { ensureBinaries } from "../src/binaries.js";

const skip =
  process.env.YTSAVE_SKIP_BINARY_DOWNLOAD === "1" ||
  process.env.YTSAVE_SKIP_BINARY_DOWNLOAD === "true" ||
  process.env.CI === "true" ||
  process.env.CI === "1";

if (!skip) {
  let printedBinary = null;
  ensureBinaries({
    onSetupProgress: ({ binary }) => {
      if (printedBinary !== binary) {
        printedBinary = binary;
        process.stderr.write(`[ytsave] Provisioning ${binary}...\n`);
      }
    },
  }).catch(() => {
    // Graceful fallback: binaries will be provisioned lazily on first execution.
  });
}
