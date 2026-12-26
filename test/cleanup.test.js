import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cleanupJob, installJob, manageCleanup, pruneDownloadCache, removeJob, syncCleanupSchedule } from "../src/cleanup.js";

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ytsave cleanup & test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, "downloads");
  const cache = path.join(root, "a".repeat(24));
  const expired = new Date(Date.now() - 25 * 3600_000);
  await fs.mkdir(cache, { recursive: true });
  for (const name of ["direct.part", "direct.json", "video.f137.mp4.ytdl"]) {
    const file = path.join(cache, name);
    await fs.writeFile(file, "partial");
    await fs.utimes(file, expired, expired);
  }
  await fs.utimes(cache, expired, expired);
  await fs.writeFile(path.join(home, "finished.mp4"), "complete");
  return { home, root, cache };
}

test("scheduled cleanup protects live processes and removes stale markers after an abrupt exit", async (t) => {
  const { home, root, cache } = await fixture(t);
  const marker = path.join(root, `.${path.basename(cache)}.${process.pid}.active`);
  await fs.writeFile(marker, "");
  assert.equal(await pruneDownloadCache(root), true);
  await assert.rejects(pruneDownloadCache(root, cache), /already running/);
  assert.equal((await fs.readdir(cache)).length, 3);
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  await fs.rename(marker, path.join(root, `.${path.basename(cache)}.${exited.pid}.active`));
  assert.equal(await pruneDownloadCache(root), false);
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal(await fs.readFile(path.join(home, "finished.mp4"), "utf8"), "complete");
});

test("standalone worker keeps fresh partials and ignores unrelated files", async (t) => {
  const { home, root, cache } = await fixture(t);
  const job = cleanupJob(root);
  await fs.mkdir(path.dirname(job.preference), { recursive: true });
  await fs.writeFile(job.preference, "enabled\n");
  t.after(() => fs.rm(job.preference, { force: true }));
  const worker = path.join(home, "worker.mjs");
  await fs.copyFile(new URL("../src/cleanup.js", import.meta.url), worker);
  const fresh = path.join(root, "b".repeat(64));
  await fs.mkdir(fresh);
  await fs.writeFile(path.join(fresh, "video.part"), "recent");
  await fs.writeFile(path.join(root, "unrelated"), "safe");
  execFileSync(job.args[0], [worker, root]);
  await assert.rejects(fs.stat(cache), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(fresh, "video.part"), "utf8"), "recent");
  assert.equal(await fs.readFile(path.join(root, "unrelated"), "utf8"), "safe");
});

test("scheduler definitions isolate cache roots, quote paths and support removal", async (t) => {
  const { root, home } = await fixture(t);
  const calls = [];
  const command = async (...args) => { calls.push(args); };
  const special = path.join(home, "$HOME 50% & '", "downloads");
  const linux = cleanupJob(special, "linux", home);
  linux.units = path.join(home, "units");
  assert.notEqual(linux.name, cleanupJob(root, "linux", home).name);
  assert.match(linux.service, /\$\$HOME 50%%/);
  assert.match(linux.timer, /OnCalendar=hourly/);
  await installJob(linux, command);
  assert.ok(calls.some(([file, args]) => file === "systemctl" && args.includes("--user") && args.includes("enable")));
  await removeJob(linux, command);
  assert.deepEqual(await fs.readdir(linux.units), []);
  const mac = cleanupJob(special, "darwin", home);
  assert.match(mac.content, /&amp;/);
  assert.match(mac.content, /StartInterval<\/key><integer>3600<\/integer>/);
  const win = cleanupJob(special, "win32", home);
  win.worker = path.join(home, "worker.mjs");
  await installJob(win, command);
  const [exe, args, env] = calls.at(-1);
  assert.equal(exe, "powershell.exe");
  assert.ok(!args.join(" ").includes(special));
  assert.equal(env.YTSAVE_ROOT, special);
  assert.match(args.at(-1), /Register-ScheduledTask/);
  assert.match(args.at(-1), /StartWhenAvailable/);
  assert.match(args.at(-1), /New-TimeSpan -Hours 1\b/);
  assert.match(args.at(-1), /AddHours\(1\) -RepetitionInterval \$interval/);
  await removeJob(win, command);
  assert.match(calls.at(-1)[1].at(-1), /Unregister-ScheduledTask/);
  await assert.rejects(fs.stat(win.worker), { code: "ENOENT" });
  await assert.rejects(installJob(win, async () => { throw new Error("denied"); }), /denied/);
  await assert.rejects(fs.stat(win.worker), { code: "ENOENT" });
});

test("default cleanup needs no scheduler, --now removes only expired downloads", async (t) => {
  const { root, cache } = await fixture(t);
  const job = cleanupJob(root);
  const fresh = path.join(root, "b".repeat(24));
  await fs.mkdir(fresh);
  await fs.writeFile(path.join(fresh, "recent.part"), "resume");
  assert.match(await manageCleanup(root, "status"), /disabled/);
  await syncCleanupSchedule(root);
  await assert.rejects(fs.stat(job.worker), { code: "ENOENT" });
  await assert.rejects(fs.stat(job.preference), { code: "ENOENT" });
  assert.match(await manageCleanup(root, "now"), /Removed 1 /);
  await assert.rejects(fs.stat(cache), { code: "ENOENT" });
  await fs.stat(path.join(fresh, "recent.part"));
  assert.match(await manageCleanup(root, "now"), /Removed 0 /);
  assert.match(await manageCleanup(root, "status"), /disabled/);
});

// Check the real hourly schedule, then trigger it through the OS without waiting an hour.
async function triggerHourlyJob(job) {
  if (job.platform === "darwin") {
    assert.match(await fs.readFile(job.plist, "utf8"), /<integer>3600<\/integer>/);
    execFileSync("/bin/launchctl", ["kickstart", `gui/${process.getuid()}/${job.name}`]);
  } else if (job.platform === "linux") {
    const timer = execFileSync("systemctl", ["--user", "cat", job.name + ".timer"], { encoding: "utf8" });
    assert.match(timer, /OnCalendar=hourly/);
    execFileSync("systemctl", ["--user", "start", "--no-block", job.name + ".service"]);
  } else {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $task = Get-ScheduledTask -TaskName '${job.name}'
      if ([System.Xml.XmlConvert]::ToTimeSpan($task.Triggers[0].Repetition.Interval).TotalSeconds -ne 3600) {
        throw 'Expected an hourly trigger'
      }
      Start-ScheduledTask -TaskName '${job.name}'
    `]);
  }
}

// Run only on disposable CI runners or when explicitly requested.
if (process.env.YTSAVE_TEST_SCHEDULER === "1") {
  test("native scheduler expires the partial and unregisters itself", { timeout: 150000 }, async (t) => {
    const { root, home, cache } = await fixture(t);
    const job = cleanupJob(root);
    if (process.platform === "linux" && spawnSync("systemctl", ["--user", "show"]).status !== 0) {
      const service = path.join(home, job.name + ".service");
      const timer = path.join(home, job.name + ".timer");
      await fs.writeFile(service, job.service);
      await fs.writeFile(timer, job.timer);
      execFileSync("systemd-analyze", ["verify", service, timer]);
      t.diagnostic("User bus unavailable. Verified timer and service definitions with systemd-analyze.");
      return;
    }
    try {
      // Opting in schedules an existing resumable transfer. Simulate the
      // passage of 24h only after verifying that disable cancels the task.
      const now = new Date();
      await fs.utimes(cache, now, now);
      await manageCleanup(root, "enable");
      await fs.stat(job.worker);
      await manageCleanup(root, "disable");
      await assert.rejects(fs.stat(job.worker), { code: "ENOENT" });
      await fs.stat(cache);
      await manageCleanup(root, "enable");
      if (job.platform === "win32") {
        // Simulate a 3.4.1 task with the same worker and a one-minute interval.
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
          $ErrorActionPreference = 'Stop'
          $old = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
          Set-ScheduledTask -TaskName '${job.name}' -Trigger $old | Out-Null
        `]);
      }
      await syncCleanupSchedule(root);
      const expired = new Date(Date.now() - 25 * 3600_000);
      await fs.utimes(cache, expired, expired);
      await triggerHourlyJob(job);
      for (let i = 0; i < 120; i++) {
        await delay(1000);
        if (!(await fs.stat(job.worker).catch(() => null))) break;
      }
      await assert.rejects(fs.stat(cache), { code: "ENOENT" });
      await assert.rejects(fs.stat(job.worker), { code: "ENOENT" });
      assert.equal(await fs.readFile(path.join(home, "finished.mp4"), "utf8"), "complete");
    } finally {
      await manageCleanup(root, "disable");
    }
  });
}
