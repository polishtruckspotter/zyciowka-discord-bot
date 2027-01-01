const { readFile } = require("node:fs/promises");
const os = require("node:os");
const { performance } = require("node:perf_hooks");

function getAvailableCores() {
  return Math.max(1, os.availableParallelism());
}

function parseCgroupV2Snapshot(stat, cpuMax, availableCores = getAvailableCores()) {
  const usageMatch = stat.match(/^usage_usec\s+(\d+)$/m);
  const [quotaText, periodText] = cpuMax.trim().split(/\s+/);
  const period = Number(periodText);
  const quota = quotaText === "max" ? null : Number(quotaText);
  const cores = quota === null ? availableCores : quota / period;

  if (!usageMatch || !Number.isFinite(cores) || cores <= 0 || !Number.isFinite(period) || period <= 0) {
    throw new Error("Nieprawidłowe dane limitu CPU cgroup v2.");
  }

  return { usageMicroseconds: Number(usageMatch[1]), cores, sampledAt: performance.now() };
}

function parseCgroupV1Snapshot(usageNanoseconds, quotaMicroseconds, periodMicroseconds, availableCores = getAvailableCores()) {
  const usage = Number(usageNanoseconds);
  const quota = Number(quotaMicroseconds);
  const period = Number(periodMicroseconds);
  const cores = quota === -1 ? availableCores : quota / period;

  if (!Number.isFinite(usage) || !Number.isFinite(cores) || cores <= 0 || !Number.isFinite(period) || period <= 0) {
    throw new Error("Nieprawidłowe dane limitu CPU cgroup v1.");
  }

  return { usageMicroseconds: usage / 1000, cores, sampledAt: performance.now() };
}

function calculateContainerCpuPercent(previous, current) {
  const elapsedMilliseconds = current.sampledAt - previous.sampledAt;
  const elapsedMicroseconds = elapsedMilliseconds * 1000;
  const elapsedCpuMicroseconds = current.usageMicroseconds - previous.usageMicroseconds;
  if (elapsedMicroseconds <= 0 || elapsedCpuMicroseconds < 0 || current.cores <= 0) {
    throw new Error("Nie można obliczyć zużycia CPU z próbek cgroup.");
  }

  return (elapsedCpuMicroseconds / (elapsedMicroseconds * current.cores)) * 100;
}

function exceedsCpuLimit(percent, limitPercent) {
  return Number.isFinite(percent) && percent >= limitPercent;
}

async function readFiles(paths) {
  return Promise.all(paths.map((filePath) => readFile(filePath, "utf8")));
}

async function readContainerCpuSnapshot() {
  try {
    const [stat, cpuMax] = await readFiles(["/sys/fs/cgroup/cpu.stat", "/sys/fs/cgroup/cpu.max"]);
    return parseCgroupV2Snapshot(stat, cpuMax);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const v1Groups = [
    [
      "/sys/fs/cgroup/cpuacct/cpuacct.usage",
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us",
    ],
    [
      "/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage",
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us",
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us",
    ],
  ];
  for (const paths of v1Groups) {
    try {
      const [usage, quota, period] = await readFiles(paths);
      return parseCgroupV1Snapshot(usage, quota, period);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  throw new Error("Nie można odczytać limitu CPU kontenera z cgroup v1/v2.");
}

module.exports = {
  calculateContainerCpuPercent,
  exceedsCpuLimit,
  parseCgroupV1Snapshot,
  parseCgroupV2Snapshot,
  readContainerCpuSnapshot,
};
