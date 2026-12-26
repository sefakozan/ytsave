// This module also runs independently from the user scheduler. Keep it free
// of package imports so a queued cleanup survives an npm update or removal.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_CACHE_NAME = /^(?:[a-f0-9]{24}|[a-f0-9]{64})$/;

// Appending to a .part file does not update its parent directory's mtime.
// Check nested playlist entries too, without following symbolic links.
async function cacheIsExpired(dir, cutoff) {
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.mtimeMs > cutoff) return false;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!(await cacheIsExpired(file, cutoff))) return false;
    } else if ((await fsp.lstat(file)).mtimeMs > cutoff) {
      return false;
    }
  }
  return true;
}

export async function pruneDownloadCache(root, tempDir) {
  const cutoff = Date.now() - RESUME_WINDOW_MS;
  let entries;
  try {
    if (!(await fsp.lstat(root)).isDirectory()) throw new Error("Invalid download cache root");
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
  let pending = false;
  const active = new Set();
  for (const entry of entries) {
    const match = /^\.([a-f0-9]{24}|[a-f0-9]{64})\.(\d+)\.active$/.exec(entry.name);
    if (!match || !entry.isFile() || Number(match[2]) < 1) continue;
    try {
      process.kill(Number(match[2]), 0);
    } catch (err) {
      if (err.code === "ESRCH") {
        await fsp.unlink(path.join(root, entry.name)).catch(() => {});
        continue;
      }
    }
    active.add(match[1]);
  }
  if (tempDir && active.has(path.basename(tempDir))) {
    throw new Error("This download is already running in another session.");
  }
  for (const entry of entries) {
    if (!DOWNLOAD_CACHE_NAME.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (!entry.isDirectory()) {
      if (dir === tempDir) throw new Error("Invalid download cache directory");
      continue;
    }
    try {
      if (!active.has(entry.name) && await cacheIsExpired(dir, cutoff)) {
        await fsp.rm(dir, { recursive: true, force: true });
        continue;
      }
    } catch (err) {
      // A busy unrelated cache should not block the requested download.
      // Never append to expired data if cleanup of this download failed.
      if (dir === tempDir && err.code !== "ENOENT") throw err;
    }
    pending = true;
  }
  return pending || active.size > 0;
}

const execute = promisify(execFile);
const moduleFile = fileURLToPath(import.meta.url);
const run = (file, args, env = {}) => execute(file, args, {
  windowsHide: true,
  timeout: 15000,
  env: { ...process.env, ...env },
});

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// systemd still expands specifiers and environment variables inside quotes.
function systemdArg(value) {
  return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
    .replaceAll("%", "%%").replaceAll("$", "$$$$") + '"';
}

export function cleanupJob(root, platform = process.platform, home = os.homedir(), node = process.execPath) {
  if (!path.isAbsolute(root) || path.basename(root) !== "downloads" ||
      [root, home, node].some((arg) => /[\r\n\0]/.test(arg))) {
    throw new Error("Invalid cleanup path");
  }
  const key = createHash("sha256").update(JSON.stringify([home, root])).digest("hex").slice(0, 24);
  const name = `org.ytsave.cleanup.${key}`;
  const data = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
      : path.join(home, ".local", "share");
  const worker = path.join(data, "ytsave", "cleanup", name + ".mjs");
  const args = [node, worker, root];
  const job = { name, worker, args, platform };

  if (platform === "darwin") {
    const plist = path.join(home, "Library", "LaunchAgents", name + ".plist");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>StartInterval</key><integer>60</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;
    return { ...job, plist, content };
  }
  if (platform === "linux") {
    const units = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd", "user");
    const service = `[Unit]
Description=Clean up expired ytsave partial downloads
[Service]
Type=oneshot
ExecStart=${args.map(systemdArg).join(" ")}
`;
    const timer = `[Unit]
Description=Check pending ytsave downloads
[Timer]
OnCalendar=minutely
AccuracySec=1s
[Install]
WantedBy=timers.target
`;
    return { ...job, units, service, timer };
  }
  if (platform === "win32") return job;
  throw new Error("No supported user scheduler");
}

// Pass paths as data, including when they contain spaces or shell metacharacters.
const registerTask = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute $env:YTSAVE_NODE -Argument ('"' + $env:YTSAVE_WORKER + '" "' + $env:YTSAVE_ROOT + '"')
$existing = Get-ScheduledTask -TaskName $env:YTSAVE_TASK -ErrorAction SilentlyContinue
if ($existing -and $existing.State -ne 'Disabled' -and $existing.Actions[0].Execute -eq $action.Execute -and $existing.Actions[0].Arguments -eq $action.Arguments) { exit 0 }
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $env:YTSAVE_TASK -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
`;

function windowsTask(job, remove, command) {
  const [node, worker, root] = job.args;
  const script = remove
    ? "$ErrorActionPreference = 'Stop'; Unregister-ScheduledTask -TaskName $env:YTSAVE_TASK -Confirm:$false"
    : registerTask;
  return command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    YTSAVE_TASK: job.name, YTSAVE_NODE: node, YTSAVE_WORKER: worker, YTSAVE_ROOT: root,
  });
}

async function writeChanged(file, content) {
  const previous = await fsp.readFile(file, "utf8").catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (previous === content) return false;
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    await fsp.writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
  return true;
}

export async function installJob(job, command = run) {
  const { name, worker } = job;
  if (job.platform === "linux") {
    // Confirm a user manager is reachable before writing any unit files.
    await command("systemctl", ["--user", "show", "--property=Version"]);
  }
  const existing = await fsp.lstat(worker).catch(() => null);
  await writeChanged(worker, await fsp.readFile(moduleFile, "utf8"));
  try {
    await registerJob(job, command);
  } catch (err) {
    if (!existing) {
      const files = [worker];
      if (job.plist) files.push(job.plist);
      if (job.units) files.push(path.join(job.units, name + ".service"), path.join(job.units, name + ".timer"));
      for (const file of files) await fsp.unlink(file).catch(() => {});
    }
    throw err;
  }
}

async function registerJob(job, command) {
  const { name } = job;
  if (job.platform === "darwin") {
    const domain = `gui/${process.getuid()}`;
    const changed = await writeChanged(job.plist, job.content);
    const loaded = await command("/bin/launchctl", ["print", domain + "/" + name]).then(() => true, () => false);
    if (loaded && !changed) return;
    if (loaded) await command("/bin/launchctl", ["bootout", domain + "/" + name]);
    await command("/bin/launchctl", ["bootstrap", domain, job.plist]);
  } else if (job.platform === "linux") {
    const unit = path.join(job.units, name);
    const serviceChanged = await writeChanged(unit + ".service", job.service);
    const timerChanged = await writeChanged(unit + ".timer", job.timer);
    if (serviceChanged || timerChanged) await command("systemctl", ["--user", "daemon-reload"]);
    await command("systemctl", ["--user", "enable", "--now", name + ".timer"]);
  } else {
    await windowsTask(job, false, command);
  }
}

export async function removeJob(job, command = run) {
  const { name, worker } = job;
  if (job.platform === "darwin") {
    // bootout can terminate this very process, so remove the files first.
    await fsp.rm(job.plist, { force: true });
    await fsp.rm(worker, { force: true });
    await command("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${name}`]);
    return;
  }
  if (job.platform === "linux") {
    await command("systemctl", ["--user", "disable", "--now", name + ".timer"]);
    const unit = path.join(job.units, name);
    await fsp.rm(unit + ".timer", { force: true });
    await fsp.rm(unit + ".service", { force: true });
    await command("systemctl", ["--user", "daemon-reload"]);
  } else {
    await windowsTask(job, true, command);
  }
  await fsp.rm(worker, { force: true });
}

const installing = new Map();
export function scheduleCleanup(root) {
  if (!installing.has(root)) {
    const promise = installJob(cleanupJob(root)).finally(() => installing.delete(root));
    installing.set(root, promise);
  }
  return installing.get(root);
}

async function cleanOnce(root) {
  const job = cleanupJob(root);
  if (!(await pruneDownloadCache(root))) await removeJob(job);
}

// macOS commonly resolves /var to /private/var in import.meta.url.
if (process.argv[1] && path.basename(process.argv[1]) === path.basename(moduleFile)
    && realpathSync(process.argv[1]) === moduleFile) {
  cleanOnce(process.argv[2]).catch(() => { process.exitCode = 1; });
}
