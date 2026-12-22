import { spawn } from "node:child_process";

/**
 * Create a standardized AbortError instance matching Web/Node AbortController conventions.
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = "Download cancelled") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Controller to coordinate pausing and resuming active downloads across CLI and programmatic callers.
 */
export class PauseController {
  #paused = false;
  /** @type {Set<(paused: boolean) => void>} */
  #listeners = new Set();

  get paused() {
    return this.#paused;
  }

  /**
   * Pause the active download. Returns `true` if state changed to paused.
   * @returns {boolean}
   */
  pause() {
    if (this.#paused) return false;
    this.#paused = true;
    for (const listener of this.#listeners) {
      listener(true);
    }
    return true;
  }

  /**
   * Resume a paused download. Returns `true` if state changed to running.
   * @returns {boolean}
   */
  resume() {
    if (!this.#paused) return false;
    this.#paused = false;
    for (const listener of this.#listeners) {
      listener(false);
    }
    return true;
  }

  /**
   * Toggle between paused and running states. Returns the new `paused` boolean state.
   * @returns {boolean}
   */
  toggle() {
    if (this.#paused) {
      this.resume();
      return false;
    }
    this.pause();
    return true;
  }

  /**
   * Subscribe to pause/resume transitions. Returns an unsubscribe function.
   * @param {(paused: boolean) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Resolve immediately if running, or wait until resumed (rejecting if `signal` aborts).
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  waitIfPaused(signal) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (!this.#paused) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        off();
        signal?.removeEventListener("abort", onAbort);
      };
      const off = this.onChange((paused) => {
        if (!paused) {
          cleanup();
          resolve();
        }
      });
      const onAbort = () => {
        cleanup();
        reject(createAbortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Resolve executable and argument list so `.js`/`.mjs`/`.cjs` scripts run directly under
 * `process.execPath` on Windows and Unix with `shell: false` (avoiding `cmd.exe` injection
 * and Windows `spawn EINVAL` errors).
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {{file: string, args: string[]}}
 */
export function resolveSpawnCommand(command, args) {
  if (/\.(?:m|c)?js$/i.test(command)) {
    return {
      file: process.execPath,
      args: [command, ...args],
    };
  }
  return { file: command, args };
}

/**
 * Whether the current OS natively supports POSIX process-group `SIGSTOP` / `SIGCONT`.
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function supportsPosixSuspend(platform = process.platform) {
  return platform !== "win32";
}

/**
 * Send a signal to a POSIX process group (`-pid`) when detached, falling back to direct child kill.
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} sig
 * @param {boolean} [useGroup]
 */
function signalPosixChild(child, sig, useGroup = true) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (useGroup) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Fall back to direct child signal
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Process already exited
  }
}

/**
 * Suspend a running POSIX child process tree in place (`SIGSTOP`).
 * @param {import("node:child_process").ChildProcess} child
 * @param {boolean} [useGroup]
 */
export function suspendPosixProcess(child, useGroup = true) {
  signalPosixChild(child, "SIGSTOP", useGroup);
}

/**
 * Resume a suspended POSIX child process tree (`SIGCONT`).
 * @param {import("node:child_process").ChildProcess} child
 * @param {boolean} [useGroup]
 */
export function resumePosixProcess(child, useGroup = true) {
  signalPosixChild(child, "SIGCONT", useGroup);
}

/**
 * Terminate an entire Windows process tree (including PyInstaller worker & FFmpeg children)
 * so no background process remains locking `.part` files.
 * @param {number | undefined} pid
 * @returns {Promise<void>}
 */
function killWindowsProcessTree(pid) {
  return new Promise((resolve) => {
    if (!pid) {
      resolve();
      return;
    }
    let killer;
    try {
      killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // already exited
      }
      resolve();
      return;
    }

    killer.on("error", () => {
      try {
        process.kill(pid);
      } catch {
        // already exited
      }
      resolve();
    });
    killer.on("close", () => resolve());
  });
}

/**
 * Gracefully terminate a child process (and any descendants), escalating cleanly if needed.
 * On POSIX, sends `SIGINT` first so Python (`yt-dlp`) flushes `.part` and `.ytdl` state to disk,
 * waking suspended processes via `SIGCONT` immediately after queuing `SIGINT`.
 * On Windows, terminates the full process tree via `taskkill /T /F` so `.part` file locks release.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @param {{useGroup?: boolean, wasPaused?: boolean, gracefulSignal?: NodeJS.Signals}} [options]
 * @returns {Promise<void>}
 */
export function terminateChildProcess(child, options = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  if (process.platform === "win32") {
    return killWindowsProcessTree(child.pid);
  }

  const useGroup = options.useGroup !== false;
  const gracefulSignal = options.gracefulSignal || "SIGINT";

  return new Promise((resolve) => {
    let termTimer = null;
    let killTimer = null;

    const cleanup = () => {
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };

    if (child.exitCode !== null || child.signalCode !== null) {
      cleanup();
      return;
    }

    child.once("close", cleanup);

    // Queue gracefulSignal before SIGCONT so a paused process handles interruption immediately on wakeup.
    signalPosixChild(child, gracefulSignal, useGroup);
    if (options.wasPaused) {
      signalPosixChild(child, "SIGCONT", useGroup);
    }

    termTimer = setTimeout(() => {
      signalPosixChild(child, "SIGTERM", useGroup);
    }, 400);
    termTimer.unref?.();

    killTimer = setTimeout(() => {
      signalPosixChild(child, "SIGKILL", useGroup);
    }, 1200);
    killTimer.unref?.();
  });
}
