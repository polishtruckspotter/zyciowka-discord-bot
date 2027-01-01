const assert = require("node:assert/strict");
const test = require("node:test");
const {
  calculateContainerCpuPercent,
  exceedsCpuLimit,
  parseCgroupV1Snapshot,
  parseCgroupV2Snapshot,
} = require("../src/cpu-usage");

test("reads cgroup v2 CPU usage and quota", () => {
  const snapshot = parseCgroupV2Snapshot(
    "usage_usec 250000\nuser_usec 180000\nsystem_usec 70000\n",
    "50000 100000",
    4,
  );

  assert.equal(snapshot.usageMicroseconds, 250000);
  assert.equal(snapshot.cores, 0.5);
});

test("reads cgroup v1 CPU usage and quota", () => {
  const snapshot = parseCgroupV1Snapshot("250000000", "50000", "100000", 4);

  assert.equal(snapshot.usageMicroseconds, 250000);
  assert.equal(snapshot.cores, 0.5);
});

test("calculates container CPU percentage relative to its allocated cores", () => {
  assert.equal(
    calculateContainerCpuPercent(
      { usageMicroseconds: 1_000_000, sampledAt: 1_000, cores: 0.5 },
      { usageMicroseconds: 1_175_000, sampledAt: 1_500, cores: 0.5 },
    ),
    70,
  );
});

test("rejects invalid cgroup quotas", () => {
  assert.throws(
    () => parseCgroupV2Snapshot("usage_usec 10\n", "0 100000"),
    /Nieprawidłowe dane/,
  );
});

test("trips the CPU guard at its configured threshold", () => {
  assert.equal(exceedsCpuLimit(34.99, 35), false);
  assert.equal(exceedsCpuLimit(35, 35), true);
  assert.equal(exceedsCpuLimit(Number.NaN, 35), false);
});
