// Splits one test file across processes: with TEST_SHARD=i/n only every n-th test (offset i-1) runs, the
// others are skipped. scripts/test-fast.mjs runs the slow files this way, n processes at once: their tests
// mostly wait on job timers in real time, so they finish about n times sooner. Without TEST_SHARD every test runs.
import { test as base } from "node:test";

const [index, count] = (process.env.TEST_SHARD ?? "").split("/").map(Number);
const sharded = Number.isInteger(index) && Number.isInteger(count) && count > 1 && index >= 1 && index <= count;
let seen = 0;

export const test = ((...args: Parameters<typeof base>) => {
  const mine = !sharded || seen++ % count! === index! - 1;
  return mine ? base(...args) : base.skip(...args);
}) as typeof base;
