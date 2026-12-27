#!/usr/bin/env node
// The whole test suite in a minute or two instead of more than ten: `npm run test:fast`.
//
// `npm test` runs the files side by side, but the tests inside one file one after another, and the agent tool
// tests mostly wait on job timers in real time (a blaze_stand case is 17 s of waiting), so agent-tools and blaze
// alone took over ten minutes. Here agent-tools runs in one process per CPU at once (test/shard.ts gives
// each process every n-th test), the other files in one process each, all through a pool of CPU-count workers.
// Pass --no-build to reuse .test-build from the last run.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const WORKERS = Math.max(2, Number(process.env.TEST_WORKERS) || availableParallelism());
// The files whose tests wait in real time, split as wide as the machine goes (one process per CPU).
const SLOW = new Set(["agent-tools.test.js"]);
const SHARDS = Math.max(1, Number(process.env.TEST_SHARDS) || WORKERS);
const root = join(import.meta.dirname, "..");
const t0 = Date.now();

if (!process.argv.includes("--no-build")) {
  for (const cmd of [["npm", ["run", "build"]], ["npx", ["tsc", "-p", "tsconfig.test.json"]]]) {
    const r = spawnSync(cmd[0], cmd[1], { cwd: root, stdio: "inherit", shell: true });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
}

const files = [
  ...readdirSync(join(root, "test")).filter((f) => f.endsWith(".test.mjs")).map((f) => join("test", f)),
  ...readdirSync(join(root, ".test-build", "test")).filter((f) => f.endsWith(".test.js")).map((f) => join(".test-build", "test", f)),
];
const jobs = files.flatMap((file) => {
  const n = SLOW.has(file.split(/[\\/]/).pop()) ? SHARDS : 1;
  return Array.from({ length: n }, (_, i) => ({ file, shard: n > 1 ? `${i + 1}/${n}` : "" }));
});
// The sharded files first: they are the long ones.
jobs.sort((a, b) => Number(Boolean(b.shard)) - Number(Boolean(a.shard)));

const totals = { pass: 0, fail: 0 };
const failures = [];
const run = (job) => new Promise((resolve) => {
  const env = { ...process.env, ...(job.shard ? { TEST_SHARD: job.shard } : {}) };
  const started = Date.now();
  const child = spawn(process.execPath, ["--test", "--test-reporter=tap", job.file], { cwd: root, env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("close", (code) => {
    const num = (k) => Number(out.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? 0);
    totals.pass += num("pass");
    totals.fail += num("fail");
    const name = job.shard ? `${job.file} [${job.shard}]` : job.file;
    if (code !== 0 || num("fail") > 0) failures.push({ name, out });
    process.stdout.write(`${code === 0 ? "ok  " : "FAIL"} ${name}  pass ${num("pass")}  fail ${num("fail")}  ${((Date.now() - started) / 1000).toFixed(0)} s\n`);
    resolve();
  });
});

const queue = [...jobs];
await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) await run(job);
}));

for (const f of failures) {
  process.stdout.write(`\n===== ${f.name} =====\n`);
  // The failing tests and what they said, not the whole report.
  const blocks = f.out.split(/\n(?=\s*(?:not )?ok \d+ )/).filter((b) => /^\s*not ok /.test(b));
  process.stdout.write((blocks.length ? blocks.join("\n") : f.out).slice(0, 20_000) + "\n");
}
process.stdout.write(`\n# pass ${totals.pass}\n# fail ${totals.fail}\n# files ${files.length}, processes ${jobs.length}, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
process.exit(failures.length ? 1 : 0);
