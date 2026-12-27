import readline from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { createAbortError } from "./process.js";
import { parseMediaUrl } from "./url.js";

const isColorEnabled =
  Boolean(process.stdout.isTTY) &&
  !process.env.NO_COLOR &&
  process.env.TERM !== "dumb";

const ansi = (open, close) => (text) =>
  isColorEnabled ? `\x1b[${open}m${text}\x1b[${close}m` : String(text);

const progressGreen = ansi(process.stdout.hasColors?.(2 ** 24) ? "38;2;105;240;136" : "92", "39");

export const style = {
  bold: ansi("1", "22"),
  dim: ansi("2", "22"),
  cyan: ansi("36", "39"),
  green: ansi("32", "39"),
  yellow: ansi("33", "39"),
  red: ansi("31", "39"),
};

/**
 * Format byte count into human-readable units (e.g. `24.3 MB`).
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

/**
 * Format duration in seconds as `MM:SS` or `HH:MM:SS`.
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/**
 * Truncate text cleanly to fit terminal width without line wrapping.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
export function truncateText(text, maxLen) {
  if (!text) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= 4) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

/**
 * Render a fixed-width bar with fractional blocks.
 * @param {number | null} percent 0..100
 * @param {number} [width]
 * @returns {string}
 */
function renderBar(percent, width) {
  if (!Number.isFinite(percent)) return style.dim("░".repeat(width));
  const clamped = Math.min(100, Math.max(0, percent));
  const steps = Math.round((clamped / 100) * width * 8);
  const full = Math.floor(steps / 8);
  const edge = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"][steps % 8];
  return progressGreen("█".repeat(full) + edge) + style.dim("░".repeat(width - full - edge.length));
}

/**
 * Terminal progress renderer for binary setup and media downloads.
 * Displays keyboard shortcut hints (`Space` to pause/resume, `Ctrl+C`/`Control+C` to cancel)
 * and degrades cleanly in non-TTY or `--quiet` environments.
 */
export class ProgressReporter {
  /**
   * @param {{
   *   quiet?: boolean,
   *   stream?: NodeJS.WriteStream,
   *   showCancelHint?: boolean,
   *   showPauseHint?: boolean
   * }} [options]
   */
  constructor(options = {}) {
    this.quiet = Boolean(options.quiet);
    this.stream = options.stream || process.stderr;
    this.isTTY = Boolean(this.stream.isTTY) && process.env.TERM !== "dumb";
    const cancelKey = process.platform === "darwin" ? "Control+C" : "Ctrl+C";
    this.showCancelHint = Boolean(options.showCancelHint);
    this.showPauseHint = Boolean(options.showPauseHint ?? options.showCancelHint);
    this.cancelHint = this.showCancelHint ? `${cancelKey} to cancel` : "";
    this.paused = false;
    this.lineWidths = [];
    this.transient = null;
    this.onResize = () => {
      if (this.transient) this.updateTransient(this.transient);
    };
    this.lastItem = null;
    this.lastPhase = null;
    this.lastDraw = -Infinity;
    this.lastProgressEvent = null;
    this.seenSetupBinaries = new Set();
    /** @type {Map<string, {downloadedBytes: number, totalBytes: number | null}>} */
    this.setupProgressMap = new Map();
  }

  /**
   * Return the visible hint lines that fit within `cols` columns.
   * @param {number} cols
   * @returns {string[]}
   */
  getHintLines(cols) {
    const hints = [];
    const available = Math.max(0, (this.stream.rows || Infinity) - 3);
    if (this.showPauseHint) {
      const pauseHint = this.paused ? "Space to resume" : "Space to pause/resume";
      if (pauseHint.length <= cols) hints.push(pauseHint);
    }
    if (this.cancelHint && this.cancelHint.length <= cols) {
      hints.push(this.cancelHint);
      if (this.lastProgressEvent?.phase === "downloading") {
        const message = "If you cancel or close the terminal, resume within 24h with the same settings.";
        if (cols >= 35) {
          const lines = [""];
          for (const word of message.split(" ")) {
            const last = lines.length - 1;
            if (lines[last].length + 1 + word.length > cols) lines.push(word);
            else lines[last] += (lines[last] ? " " : "") + word;
          }
          if (hints.length + lines.length <= available) hints.push(...lines);
        }
      }
    }
    return hints.slice(0, available);
  }

  progressOffset() {
    // Leave the cursor on an empty line. Some terminals reflow the cursor
    // line and others leave it untouched. Only count the rows above it.
    const cols = Math.max(1, this.stream.columns || 80);
    return this.lineWidths.reduce((sum, width) => sum + Math.max(1, Math.ceil(width / cols)), 0);
  }

  eraseProgress(up) {
    return up ? `\r\x1b[${up}A\x1b[J` : "\r\x1b[J";
  }

  clearLine() {
    if (this.transient === null) return;
    this.stream.off?.("resize", this.onResize);
    this.transient = null;
    const up = this.progressOffset();
    this.lineWidths = [];
    this.stream.write(up >= (this.stream.rows || Infinity) ? "\r\n" : this.eraseProgress(up));
  }

  writeLine(text) {
    if (this.quiet) return;
    this.clearLine();
    this.stream.write(`${text}\n`);
  }

  updateTransient(content) {
    if (this.quiet || !this.isTTY) return;
    const first = this.transient === null;
    if (first) this.stream.on?.("resize", this.onResize);
    this.transient = content;
    const text = typeof content === "function" ? content() : content;
    const cols = Math.max(1, (this.stream.columns || 80) - 1);
    const plain = stripVTControlCharacters(text);
    const output = plain.length > cols ? truncateText(plain, cols) : text;
    const hints = this.getHintLines(cols);
    const up = this.progressOffset();
    // Rows already in scrollback cannot be overwritten. Keep the latest state
    // and redraw once the terminal can address the whole previous frame again.
    if (up >= (this.stream.rows || Infinity)) return;
    // Let the terminal soft-wrap continuation lines. Hard breaks added
    // during a shrink would survive a later expansion and shift the bar.
    const width = cols + 1;
    const previous = this.lineWidths[0] || 0;
    const padding = previous > width ? previous - Math.min(plain.length, cols) : 0;
    const rows = [output + " ".repeat(padding)];
    if (hints.length) {
      rows.push("");
      const controls = Number(this.showPauseHint) + Number(this.showCancelHint);
      rows.push(...hints.slice(0, controls).map(style.dim));
      const note = hints.slice(controls);
      if (note.length) {
        rows.push(style.dim(note.map((line, i) => i === note.length - 1 ? line : line.padEnd(width)).join("")));
      }
    }
    const clear = first ? "" : this.eraseProgress(up);
    this.lineWidths = rows.map(line => stripVTControlCharacters(line).length);
    this.stream.write(clear + rows.join("\r\n") + "\r\n");
  }

  /**
   * Toggle paused visual indicator immediately upon user keypress.
   * @param {boolean} paused
   */
  setPaused(paused) {
    const next = Boolean(paused);
    if (this.paused === next) return;
    this.paused = next;
    if (this.quiet || !this.isTTY) return;

    if (this.lastProgressEvent) {
      this.lastDraw = performance.now();
      this.updateTransient(() => this.formatDownloadLine(this.lastProgressEvent));
    } else if (this.paused) {
      this.updateTransient(style.yellow("Paused"));
    } else {
      this.updateTransient(style.dim("Resuming…"));
    }
  }

  /**
   * Format a download/postprocess progress event into a single status row.
   * @param {Record<string, any>} evt
   * @returns {string}
   */
  formatDownloadLine(evt) {
    if (evt.phase === "processing") {
      return this.paused
        ? `${style.cyan("Preparing output…")}  ${style.yellow("Paused")}`
        : style.cyan("Preparing output…");
    }

    const columns = this.stream.columns || 80;
    const barWidth = Math.max(4, Math.min(24, columns - 7));
    const percent = Number.isFinite(evt.percent) ? `${Math.round(evt.percent)}%` : "…";
    const parts = [`${renderBar(evt.percent, barWidth)} ${percent.padStart(4)}`];
    const downloaded = formatBytes(evt.downloadedBytes);
    const total = formatBytes(evt.totalBytes);
    const size = downloaded && total ? `${downloaded} / ${total}` : downloaded || total;
    let width = barWidth + 5;

    if (this.paused) {
      for (const detail of [size, "Paused"].filter(Boolean)) {
        if (width + detail.length + 2 >= columns) continue;
        parts.push(detail === "Paused" ? style.yellow(detail) : style.dim(detail));
        width += detail.length + 2;
      }
      return parts.join("  ");
    }

    const speed = formatBytes(evt.speedBytesPerSec);
    const eta =
      Number.isFinite(evt.etaSeconds) && evt.etaSeconds >= 0
        ? `ETA ${formatDuration(evt.etaSeconds)}`
        : "";
    for (const detail of [size, speed && `${speed}/s`, eta].filter(Boolean)) {
      if (width + detail.length + 2 >= columns) continue;
      parts.push(style.dim(detail));
      width += detail.length + 2;
    }
    return parts.join("  ");
  }

  /**
   * Callback for `onSetupProgress`.
   * @param {{binary: string, downloadedBytes: number, totalBytes: number | null, percent: number | null}} evt
   */
  onSetupProgress(evt) {
    if (this.quiet) return;
    this.setupProgressMap.set(evt.binary, {
      downloadedBytes: evt.downloadedBytes,
      totalBytes: evt.totalBytes,
    });

    if (!this.isTTY) {
      if (!this.seenSetupBinaries.has(evt.binary)) {
        this.seenSetupBinaries.add(evt.binary);
        this.writeLine(`Preparing ${evt.binary}...`);
      }
      return;
    }

    let sumDownloaded = 0;
    let sumTotal = 0;
    let allHaveTotals = true;
    for (const item of this.setupProgressMap.values()) {
      sumDownloaded += item.downloadedBytes;
      if (item.totalBytes) sumTotal += item.totalBytes;
      else allHaveTotals = false;
    }

    const combinedPercent =
      allHaveTotals && sumTotal > 0
        ? Math.min(100, Math.round((sumDownloaded / sumTotal) * 100))
        : evt.percent;

    const label = this.setupProgressMap.size > 1 ? "media tools" : evt.binary;
    const bar = renderBar(combinedPercent, 20);
    const pct =
      combinedPercent !== null ? `${String(combinedPercent).padStart(3, " ")}%` : " ...";
    const sizeInfo =
      allHaveTotals && sumTotal > 0
        ? `${formatBytes(sumDownloaded)} / ${formatBytes(sumTotal)}`
        : formatBytes(sumDownloaded);
    const suffix = this.paused ? `  ${style.yellow("Paused")}` : `  ${style.dim(sizeInfo)}`;

    this.updateTransient(
      `${style.cyan("Setup")}  Preparing ${style.bold(label.padEnd(11, " "))} ${bar} ${pct}${suffix}`
    );
  }

  /**
   * Callback for `onProgress`.
   * @param {{
   *   phase: "downloading" | "processing",
   *   percent: number | null,
   *   downloadedBytes: number | null,
   *   totalBytes: number | null,
   *   speedBytesPerSec: number | null,
   *   etaSeconds: number | null,
   *   title: string | null,
   *   playlistIndex: number | null,
   *   playlistCount: number | null
   * }} evt
   */
  onDownloadProgress(evt) {
    if (this.quiet) return;

    const title = stripVTControlCharacters(evt.title || "")
      .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
      .trim();
    const position = evt.playlistIndex;
    const item = title ? JSON.stringify([position, title]) : this.lastItem;
    const changedItem = evt.phase !== "processing" && item !== this.lastItem;
    if (changedItem) {
      this.lastItem = item;
      const prefix = position
        ? `[${position}${evt.playlistCount ? `/${evt.playlistCount}` : ""}] `
        : "";
      this.writeLine(`${style.dim(prefix)}${style.bold(title)}`);
    }

    this.lastProgressEvent = evt;
    if (!this.isTTY) return;

    const now = performance.now();
    if (!changedItem && evt.phase === this.lastPhase && now - this.lastDraw < 80) return;
    this.lastPhase = evt.phase;
    this.lastDraw = now;

    this.updateTransient(() => this.formatDownloadLine(evt));
  }

  done() {
    this.clearLine();
  }
}

/**
 * Attach raw terminal keyboard controls during an interactive CLI download:
 * - `Space` toggles pause/resume via `pauseController`.
 * - `Ctrl+C` (`Control+C`) invokes `onCancel`.
 * Safely restores terminal raw mode and pauses `input` when detached.
 *
 * @param {{
 *   input?: NodeJS.ReadStream,
 *   pauseController: import("./process.js").PauseController,
 *   onCancel: () => void,
 *   enabled?: boolean
 * }} params
 * @returns {{attached: boolean, detach: () => void}}
 */
export function attachDownloadKeyControls(params) {
  const input = params.input || process.stdin;
  const enabled = params.enabled !== false;

  if (!enabled || !input?.isTTY || typeof input.setRawMode !== "function") {
    return { attached: false, detach: () => {} };
  }

  let active = true;
  const wasRaw = Boolean(input.isRaw);

  const detach = () => {
    if (!active) return;
    active = false;
    input.removeListener("keypress", onKeypress);
    try {
      input.setRawMode(wasRaw);
    } catch {
      // ignore if stream closed
    }
    input.pause?.();
  };

  const onKeypress = (str, key = {}) => {
    if (!active) return;
    if (str === "\x03" || (key.ctrl && key.name === "c")) {
      detach();
      params.onCancel();
      return;
    }
    if (str === " " || key.name === "space") {
      params.pauseController.toggle();
    }
  };

  try {
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume?.();
    input.on("keypress", onKeypress);
    return { attached: true, detach };
  } catch {
    return { attached: false, detach: () => {} };
  }
}

/**
 * Prompt the user for a text line in the terminal.
 * @param {string} label
 * @param {{defaultValue?: string, validate?: (value: string) => string | null}} [options]
 * @returns {Promise<string>}
 */
export async function promptText(label, options = {}) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const hint = options.defaultValue ? style.dim(` (${options.defaultValue})`) : "";

  try {
    while (true) {
      const answer = await new Promise((resolve, reject) => {
        const onSigInt = () => {
          rl.close();
          reject(createAbortError("Cancelled by user"));
        };
        rl.once("SIGINT", onSigInt);
        rl.question(`${style.cyan("?")} ${style.bold(label)}${hint}: `, (val) => {
          rl.removeListener("SIGINT", onSigInt);
          resolve(val);
        });
      });

      const value = answer.trim() || options.defaultValue || "";
      if (options.validate) {
        const errorMessage = options.validate(value);
        if (errorMessage) {
          process.stdout.write(`  ${style.red("Error:")} ${errorMessage}\n`);
          continue;
        }
      }
      return value;
    }
  } finally {
    rl.close();
  }
}

/**
 * Interactive single-choice selector supporting Up/Down arrow keys, number shortcuts (1..9), and Enter.
 * Falls back cleanly to a numbered line prompt if raw mode is unavailable.
 *
 * @template T
 * @param {string} label
 * @param {Array<{label: string, hint?: string, value: T}>} choices
 * @param {number} [initialIndex]
 * @returns {Promise<T>}
 */
export async function promptSelect(label, choices, initialIndex = 0) {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    typeof process.stdin.setRawMode !== "function"
  ) {
    process.stdout.write(`${style.cyan("?")} ${style.bold(label)}\n`);
    choices.forEach((choice, idx) => {
      const hint = choice.hint ? ` ${style.dim(`- ${choice.hint}`)}` : "";
      process.stdout.write(`  ${idx + 1}. ${choice.label}${hint}\n`);
    });
    const raw = await promptText("Select option", {
      defaultValue: String(initialIndex + 1),
      validate: (val) => {
        const num = Number.parseInt(val, 10);
        if (!Number.isInteger(num) || num < 1 || num > choices.length) {
          return `Enter a number between 1 and ${choices.length}`;
        }
        return null;
      },
    });
    return choices[Number.parseInt(raw, 10) - 1].value;
  }

  return new Promise((resolve, reject) => {
    let selected = initialIndex;
    let renderedLines = 0;

    const showCursor = () => {
      process.stdout.write("\x1b[?25h");
    };

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A`);
      }
      const lines = [
        `\x1b[2K${style.cyan("?")} ${style.bold(label)} ${style.dim("(Use arrow keys or 1-" + choices.length + ", press Enter)")}`,
      ];
      choices.forEach((choice, idx) => {
        const active = idx === selected;
        const pointer = active ? style.cyan(">") : " ";
        const title = active
          ? style.cyan(style.bold(`${idx + 1}. ${choice.label}`))
          : `${idx + 1}. ${choice.label}`;
        const hint = choice.hint ? `  ${style.dim(choice.hint)}` : "";
        lines.push(`\x1b[2K  ${pointer} ${title}${hint}`);
      });
      process.stdout.write(`${lines.join("\n")}\n`);
      renderedLines = lines.length;
    };

    const cleanup = () => {
      process.removeListener("exit", showCursor);
      process.stdin.removeListener("keypress", onKeypress);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
      showCursor();
    };

    const confirmSelection = () => {
      const chosen = choices[selected];
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A`);
        for (let i = 0; i < renderedLines; i++) {
          process.stdout.write("\x1b[2K\n");
        }
        process.stdout.write(`\x1b[${renderedLines}A`);
      }
      cleanup();
      process.stdout.write(
        `${style.green("+")} ${style.bold(label)}: ${style.cyan(chosen.label)}\n`
      );
      resolve(chosen.value);
    };

    const onKeypress = (str, key = {}) => {
      if (str === "\x03" || (key.ctrl && key.name === "c")) {
        cleanup();
        process.stdout.write("\n");
        reject(createAbortError("Cancelled by user"));
        return;
      }
      if (key.name === "up" || key.name === "k") {
        selected = (selected - 1 + choices.length) % choices.length;
        render();
        return;
      }
      if (key.name === "down" || key.name === "j") {
        selected = (selected + 1) % choices.length;
        render();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        confirmSelection();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number.parseInt(str, 10) - 1;
        if (idx >= 0 && idx < choices.length) {
          selected = idx;
          render();
        }
      }
    };

    readline.emitKeypressEvents(process.stdin);
    process.on("exit", showCursor);
    process.stdout.write("\x1b[?25l");
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", onKeypress);
    render();
  });
}

/**
 * Run the clean, end-user interactive download wizard.
 * @param {string} version
 */
export async function runInteractiveWizard(version) {
  process.stdout.write(
    `\n${style.bold("ytsave")} ${style.dim(`v${version}`)}\n${style.dim("----------------------------------------")}\n`
  );

  let parsedUrl = null;
  const rawUrl = await promptText("Video or playlist URL", {
    validate: (val) => {
      if (!val) return "Please enter a video or playlist URL.";
      try {
        parsedUrl = parseMediaUrl(val);
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });

  if (!parsedUrl) {
    parsedUrl = parseMediaUrl(rawUrl);
  }

  let playlist = parsedUrl.isPurePlaylist;
  if (!parsedUrl.isPurePlaylist && parsedUrl.hasListParam) {
    playlist = await promptSelect(
      "This link belongs to a playlist. What would you like to download?",
      [
        { label: "Single video only", hint: "Download only the linked video", value: false },
        { label: "Entire playlist", hint: "Download all videos in the list", value: true },
      ]
    );
  }

  const format = await promptSelect("Output format", [
    { label: "MP4", hint: "Video (Universal compatibility)", value: "mp4" },
    { label: "MP3", hint: "Audio only (MP3)", value: "mp3" },
    { label: "M4A", hint: "Audio only (Original AAC)", value: "m4a" },
    { label: "WAV", hint: "Audio only (Uncompressed)", value: "wav" },
    { label: "WEBM", hint: "Video (VP9 / AV1)", value: "webm" },
  ]);

  let quality = "best";
  if (format === "mp4" || format === "webm") {
    quality = await promptSelect("Video quality", [
      { label: "Best available", hint: "Highest resolution available", value: "best" },
      { label: "1080p", hint: "Full HD", value: "1080p" },
      { label: "720p", hint: "Standard HD", value: "720p" },
      { label: "480p", hint: "Compact size", value: "480p" },
      { label: "2160p (4K)", hint: "Ultra HD when available", value: "2160p" },
    ]);
  }

  const output = await promptText("Output folder", {
    defaultValue: ".",
  });

  process.stdout.write(`${style.dim("----------------------------------------")}\n`);

  return {
    url: parsedUrl.url,
    format,
    quality,
    output,
    playlist,
  };
}
