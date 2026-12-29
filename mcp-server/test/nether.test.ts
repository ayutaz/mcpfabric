import assert from "node:assert/strict";
import { test } from "node:test";

import { JobCancelled } from "../src/agent/jobs.js";
import { ARM, awaySide, openSide, spiralCorner, timeBoxed, triangulate, yawCompass } from "../src/agent/nether.js";

test("the search spiral turns clockwise with arms one ARM longer every two turns", () => {
  const o = { x: 10, y: 64, z: -5 };
  const corners = [0, 1, 2, 3, 4, 5].map((i) => spiralCorner(o, 0, i));
  assert.deepEqual(corners.map((c) => [c.x - o.x, c.z - o.z]), [
    [ARM, 0], // east
    [ARM, ARM], // south
    [-ARM, ARM], // west, twice as long
    [-ARM, -ARM], // north
    [2 * ARM, -ARM], // east, three times
    [2 * ARM, 2 * ARM], // south
  ]);
  // Starting north: north, east, south, west.
  const n = [0, 1, 2].map((i) => spiralCorner(o, 3, i));
  assert.deepEqual(n.map((c) => [c.x - o.x, c.z - o.z]), [[0, -ARM], [ARM, -ARM], [ARM, ARM]]);
  assert.ok(corners.every((c) => c.y === 64));
});

test("the first arm goes where the floor lies at the player's height", () => {
  const at = { x: 8, y: 64, z: 8 };
  const chunks = [
    // west: open at this height
    { cx: -1, cz: 0, y: 64 }, { cx: -2, cz: 0, y: 66 }, { cx: -3, cz: 1, y: 60 },
    // east: the floor far below (a drop) or none found
    { cx: 1, cz: 0, y: 35 }, { cx: 2, cz: 0 }, { cx: 3, cz: 0, y: 90 },
    // north: one
    { cx: 0, cz: -2, y: 64 },
  ];
  assert.equal(openSide(chunks, at), 2);
  assert.equal(openSide([], at), 0, "east when nothing tells");
});

test("a spawner's yaw reads as a compass direction (yaw 0 is south, 90 west)", () => {
  assert.equal(yawCompass(0), "S");
  assert.equal(yawCompass(90), "W");
  assert.equal(yawCompass(-90), "E");
  assert.equal(yawCompass(180), "N");
  assert.equal(yawCompass(-135), "NE");
});

test("by a spawner the first arm goes away from its blazes", () => {
  assert.equal(awaySide({ x: 10, y: 60, z: 40 }, { x: 15, y: 58, z: 42 }), 2, "blazes east: west");
  assert.equal(awaySide({ x: 10, y: 60, z: 40 }, { x: 11, y: 58, z: 50 }), 3, "blazes south: north");
  assert.equal(awaySide({ x: 0, y: 60, z: 0 }, { x: 0, y: 60, z: -9 }), 1);
});

test("bearings from three spots place the nearest of several spawners", () => {
  // Like the mod: yaw to each spawner, rounded to 15 degrees.
  const spawners = [{ x: 13, z: 40 }, { x: 60, z: -70 }, { x: -110, z: -20 }];
  const view = (at: { x: number; y: number; z: number }) => ({
    at,
    yaws: spawners.map((s) => {
      let yaw = Math.round((Math.atan2(-(s.x - at.x), s.z - at.z) * 180) / Math.PI / 15) * 15;
      if (yaw >= 180) yaw -= 360;
      return yaw;
    }),
  });
  const views = [view({ x: -4, y: 65, z: 11 }), view({ x: 16, y: 65, z: 11 }), view({ x: -4, y: 65, z: 31 })];
  const best = triangulate(views).filter((c) => c.votes >= 3);
  assert.ok(best.length > 0);
  assert.ok(Math.hypot(best[0]!.x - 13, best[0]!.z - 40) <= 14, `nearest placed near 13 40: ${JSON.stringify(best[0])}`);
  // Two spots only: still a crossing, with two votes.
  assert.ok(triangulate(views.slice(0, 2)).some((c) => Math.hypot(c.x - 13, c.z - 40) <= 14));
});

test("a time-boxed part of a job is cancelled at its limit, not the job", async () => {
  const outer = new AbortController();
  const ctx = {
    signal: outer.signal,
    log: () => undefined,
    progress: () => undefined,
    checkpoint: () => undefined,
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  };
  const box = timeBoxed(ctx, 30);
  await assert.rejects(box.sub.sleep(5000), JobCancelled);
  assert.ok(box.timedOut());
  assert.throws(() => box.sub.checkpoint(), JobCancelled);
  assert.equal(outer.signal.aborted, false);
  box.done();
  const quick = timeBoxed(ctx, 5000);
  await quick.sub.sleep(5);
  assert.equal(quick.timedOut(), false);
  quick.done();
});
