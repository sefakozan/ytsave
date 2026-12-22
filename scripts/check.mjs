import * as ytsave from "../src/index.js";

const expectedExports = [
  "downloadVideo",
  "downloadPlaylist",
  "download",
  "getVideoInfo",
  "ensureBinaries",
  "updateBinaries",
  "getBinaryStatus",
  "parseMediaUrl",
  "PauseController",
];

for (const name of expectedExports) {
  if (typeof ytsave[name] !== "function") {
    throw new Error(`Missing expected export: ${name}`);
  }
}

console.log("Verified exports:", Object.keys(ytsave).join(", "));
